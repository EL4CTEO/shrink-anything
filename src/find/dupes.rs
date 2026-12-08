//! Duplicates: files and definitions that are the same code twice. Merging them takes judgment
//! (which copy stays, who imports what), so these go to the agent, not to the automatic cut.

use crate::index::Index;
use crate::lang::Kind;
use crate::util::{self, FastMap};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

const MIN_LINES: usize = 6;
const MIN_CHARS: usize = 160;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Copy {
    pub path: String,
    /// 1-based, inclusive. 0..0 for a whole file.
    pub start: usize,
    pub end: usize,
    pub name: String,
}

impl DupeGroup {
    /// Bytes that go if one copy stays.
    pub fn reclaim_bytes(&self) -> u64 {
        self.bytes * (self.copies.len() as u64).saturating_sub(1)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DupeGroup {
    /// "file" or "code".
    pub kind: String,
    /// Lines in one copy.
    pub lines: usize,
    /// Lines that go if one copy stays.
    pub reclaim: usize,
    /// Bytes in one copy, for assets.
    #[serde(default)]
    pub bytes: u64,
    pub copies: Vec<Copy>,
}

/// Appends code with whitespace squeezed out and its own name replaced, so two copies under different names match.
fn normalize_into(text: &str, name: &str, out: &mut String) {
    fn push_word(out: &mut String, word: &str, name: &str) {
        out.push_str(if word == name { "\u{1}" } else { word });
        out.push(' ');
    }
    let mut word_start = None;
    for (i, c) in text.char_indices() {
        if crate::lex::is_word(c) {
            word_start.get_or_insert(i);
            continue;
        }
        if let Some(start) = word_start.take() {
            push_word(out, &text[start..i], name);
        }
        if !c.is_whitespace() {
            out.push(c);
        }
    }
    if let Some(start) = word_start {
        push_word(out, &text[start..], name);
    }
}

#[cfg(test)]
fn normalize(text: &str, name: &str) -> String {
    let mut out = String::new();
    normalize_into(text, name, &mut out);
    out
}

/// Groups of two or more members that share a key, in the order their first member appears.
fn repeated<T>(keyed: impl IntoIterator<Item = (u64, T)>) -> Vec<Vec<T>> {
    let mut seen: FastMap<u64, usize> = FastMap::default();
    let mut groups: Vec<Vec<T>> = Vec::new();
    for (key, member) in keyed {
        match seen.get(&key) {
            Some(&g) => groups[g].push(member),
            None => {
                seen.insert(key, groups.len());
                groups.push(vec![member]);
            }
        }
    }
    groups.retain(|g| g.len() > 1);
    groups
}

pub fn find(ix: &Index) -> Vec<DupeGroup> {
    let mut groups: Vec<DupeGroup> = Vec::new();

    // whole files
    let hashes: Vec<Option<u64>> = ix
        .files
        .par_iter()
        .map_init(String::new, |buf, file| {
            let e = &file.entry;
            if e.lang.is_none() || e.generated || file.line_count() < MIN_LINES {
                return None;
            }
            buf.clear();
            normalize_into(file.refs(), "", buf);
            // a file of comments, or an empty __init__.py, is the same as every other one
            (buf.len() >= MIN_CHARS).then(|| util::fast_hash(buf.as_bytes()))
        })
        .collect();
    let mut whole = vec![false; ix.files.len()];
    for files in repeated(hashes.iter().enumerate().filter_map(|(fi, h)| h.map(|h| (h, fi)))) {
        // tests are never touched: a copy that only tests have is nobody's to merge
        if files.iter().all(|fi| ix.files[*fi].entry.test) {
            continue;
        }
        let lines = ix.files[files[0]].line_count();
        for &fi in &files {
            whole[fi] = true;
        }
        groups.push(DupeGroup {
            kind: "file".into(),
            lines,
            reclaim: lines * (files.len() - 1),
            bytes: 0,
            copies: files
                .iter()
                .map(|fi| Copy { path: ix.files[*fi].entry.rel.clone(), start: 0, end: 0, name: String::new() })
                .collect(),
        });
    }

    // definitions
    let bodies: Vec<Vec<(u64, (usize, usize))>> = ix
        .files
        .par_iter()
        .enumerate()
        .map_init(String::new, |buf, (fi, file)| {
            if file.entry.generated || whole[fi] {
                return Vec::new();
            }
            let mut found = Vec::new();
            for (di, d) in file.defs.iter().enumerate() {
                if !matches!(d.kind, Kind::Function | Kind::Method | Kind::Type) || d.end - d.line + 1 < MIN_LINES {
                    continue;
                }
                // the name is only replaced on its own line: f() { g.f() } and h() { g.h() } are different code
                let text = file.lines(d.line, d.end);
                let (head, rest) = text.split_once('\n').unwrap_or((text, ""));
                buf.clear();
                normalize_into(head, &d.name, buf);
                normalize_into(rest, "", buf);
                if buf.len() >= MIN_CHARS {
                    found.push((util::fast_hash(buf.as_bytes()), (fi, di)));
                }
            }
            found
        })
        .collect();
    let mut code = repeated(bodies.into_iter().flatten());
    code.retain(|g| g.iter().any(|(fi, _)| !ix.files[*fi].entry.test));
    // biggest first, so a duplicated class hides its duplicated methods
    code.sort_by_key(|g| std::cmp::Reverse(ix.files[g[0].0].defs[g[0].1].end - ix.files[g[0].0].defs[g[0].1].line));
    let mut covered: Vec<(usize, usize, usize)> = Vec::new();
    for group in code {
        let span = |&(fi, di): &(usize, usize)| {
            let d = &ix.files[fi].defs[di];
            (fi, d.line, d.end)
        };
        if group.iter().all(|m| {
            let (fi, s, e) = span(m);
            covered.iter().any(|&(cf, cs, ce)| cf == fi && cs <= s && e <= ce)
        }) {
            continue;
        }
        covered.extend(group.iter().map(span));
        let (_, s, e) = span(&group[0]);
        let lines = e - s + 1;
        groups.push(DupeGroup {
            kind: "code".into(),
            lines,
            reclaim: lines * (group.len() - 1),
            bytes: 0,
            copies: group
                .iter()
                .map(|&(fi, di)| {
                    let d = &ix.files[fi].defs[di];
                    Copy {
                        path: ix.files[fi].entry.rel.clone(),
                        start: d.line + 1,
                        end: d.end + 1,
                        name: d.name.clone(),
                    }
                })
                .collect(),
        });
    }
    for g in &mut groups {
        g.copies.sort_by(|a, b| (&a.path, a.start).cmp(&(&b.path, b.start)));
    }
    groups.sort_by(|a, b| b.reclaim.cmp(&a.reclaim).then_with(|| a.copies[0].path.cmp(&b.copies[0].path)));
    groups
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizing_ignores_layout_and_the_name() {
        let a = normalize("def area(w, h):\n    return w * h  \n", "area");
        let b = normalize("def size(w,h):\n\treturn w*h\n", "size");
        assert_eq!(a, b);
        assert_ne!(a, normalize("def size(w, h):\n    return w + h\n", "size"));
    }
}
