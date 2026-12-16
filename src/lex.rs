//! One scanner for every language: finds comments and strings, so the rest only ever looks at code.
//!
//! It returns two copies of the text, both the same length as the original with line breaks kept:
//! code, where comments and strings are blanked (for finding definitions and matching brackets), and
//! refs, where only comments are blanked (for counting mentions: a name in a string still counts).

use crate::lang::Spec;

pub struct Lexed {
    pub code: String,
    pub refs: String,
    /// Starts of strings that end in _, like "handle_": names built at run time.
    pub prefixes: Vec<String>,
    /// Folder and file names that appear in path-like strings.
    pub path_parts: Vec<String>,
    /// Ends of strings that start with _, like "_exporter": names built at run time as name + "_exporter".
    pub suffixes: Vec<String>,
}

/// A character that can be part of a name: exactly what `\w` matches in the definition patterns,
/// so a mention is split where a definition is. Names like résumé_title or dаta_format are whole.
pub fn is_word(c: char) -> bool {
    if c.is_ascii() { c.is_ascii_alphanumeric() || c == '_' } else { regex_syntax::is_word_character(c) }
}

/// A byte that can be part of a name, for scans that walk bytes. Any byte of a non-ASCII
/// character counts: it may belong to a letter.
fn is_ident(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || !b.is_ascii()
}

/// Calls f with every identifier in text.
pub fn idents(text: &str, mut f: impl FnMut(&str)) {
    let mut chars = text.char_indices().peekable();
    while let Some((start, first)) = chars.next() {
        if !is_word(first) {
            continue;
        }
        let mut end = start + first.len_utf8();
        while let Some(&(i, c)) = chars.peek()
            && is_word(c)
        {
            end = i + c.len_utf8();
            chars.next();
        }
        // a number, with any letters glued to it, is not a name
        if !first.is_ascii_digit() {
            f(&text[start..end]);
        }
    }
}

/// How many times word appears in text as a whole identifier.
pub fn count_word(text: &str, word: &str) -> u32 {
    let mut n = 0;
    idents(text, |t| n += u32::from(t == word));
    n
}

fn blank(buf: &mut [u8], from: usize, to: usize) {
    for b in &mut buf[from..to] {
        if *b != b'\n' && *b != b'\r' {
            *b = b' ';
        }
    }
}

fn find(b: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    if from >= b.len() {
        return None;
    }
    b[from..].windows(needle.len()).position(|w| w == needle).map(|p| p + from)
}

fn line_end(b: &[u8], from: usize) -> usize {
    b[from..].iter().position(|&c| c == b'\n').map_or(b.len(), |p| p + from)
}

/// The end of a Lua long bracket ([[ ... ]] or [==[ ... ]==]) opening at at.
fn lua_long(b: &[u8], at: usize) -> Option<usize> {
    if b.get(at) != Some(&b'[') {
        return None;
    }
    let mut j = at + 1;
    while b.get(j) == Some(&b'=') {
        j += 1;
    }
    if b.get(j) != Some(&b'[') {
        return None;
    }
    let mut close = vec![b']'];
    close.extend(std::iter::repeat_n(b'=', j - at - 1));
    close.push(b']');
    Some(find(b, j + 1, &close).map_or(b.len(), |p| p + close.len()))
}

/// The end of a Rust raw string (r"..." or r#"..."#) starting at the r.
fn rust_raw(b: &[u8], i: usize) -> Option<usize> {
    let mut j = i + 1;
    while b.get(j) == Some(&b'#') {
        j += 1;
    }
    if b.get(j) != Some(&b'"') {
        return None;
    }
    let mut close = vec![b'"'];
    close.extend(std::iter::repeat_n(b'#', j - i - 1));
    Some(find(b, j + 1, &close).map_or(b.len(), |p| p + close.len()))
}

/// The end of a Rust char literal at the quote, or None for a lifetime.
fn rust_char(b: &[u8], i: usize) -> Option<usize> {
    let next = *b.get(i + 1)?;
    if next == b'\\' {
        // Skip the escaped byte itself: for '\'' it is the quote we're looking for, and would
        // close the literal one byte early, leaving the real closing quote to start a bogus one.
        let start = (i + 3).min(b.len());
        return b[start..].iter().take(12).position(|&c| c == b'\'').map(|p| start + p + 1);
    }
    let len = match next {
        0x00..0x80 => 1,
        0xC0..0xE0 => 2,
        0xE0..0xF0 => 3,
        _ => 4,
    };
    (b.get(i + 1 + len) == Some(&b'\'')).then_some(i + 2 + len)
}

/// The end of a JavaScript regex literal at the slash, or None for a division.
fn js_regex(b: &[u8], i: usize) -> Option<usize> {
    let mut k = i;
    while k > 0 && matches!(b[k - 1], b' ' | b'\t') {
        k -= 1;
    }
    let starts_expression = if k == 0 || b[k - 1] == b'\n' || b"(,=:[!&|?{};+-*%>~^".contains(&b[k - 1]) {
        true
    } else {
        let mut w = k;
        while w > 0 && is_ident(b[w - 1]) {
            w -= 1;
        }
        matches!(
            &b[w..k],
            b"return"
                | b"typeof"
                | b"case"
                | b"in"
                | b"of"
                | b"void"
                | b"delete"
                | b"instanceof"
                | b"new"
                | b"else"
                | b"do"
                | b"yield"
                | b"await"
                | b"throw"
        )
    };
    if !starts_expression {
        return None;
    }
    let mut j = i + 1;
    let mut class = false;
    while j < b.len() && b[j] != b'\n' {
        match b[j] {
            b'\\' => j += 1,
            b'[' => class = true,
            b']' => class = false,
            b'/' if !class => {
                j += 1;
                while j < b.len() && b[j].is_ascii_alphabetic() {
                    j += 1;
                }
                return Some(j);
            }
            _ => {}
        }
        j += 1;
    }
    None
}

/// (end, length of each delimiter) of the string whose opening quote is at i.
fn string_end(b: &[u8], i: usize, spec: &Spec) -> (usize, usize) {
    let q = b[i];
    let n = b.len();
    let raw = q == b'\x60' && spec.name == "Go";
    if spec.triple && b.get(i + 1) == Some(&q) && b.get(i + 2) == Some(&q) {
        let mut j = i + 3;
        while j < n {
            if b[j] == b'\\' {
                j += 2;
                continue;
            }
            if b[j] == q && b.get(j + 1) == Some(&q) && b.get(j + 2) == Some(&q) {
                return (j + 3, 3);
            }
            j += 1;
        }
        return (n, 3);
    }
    let mut j = i + 1;
    while j < n {
        let c = b[j];
        if c == b'\\' && !raw {
            j += 2;
            continue;
        }
        if c == q {
            return (j + 1, 1);
        }
        if c == b'\n' && !spec.multiline && q != b'\x60' {
            return (j, 1);
        }
        j += 1;
    }
    (n, 1)
}

fn record(content: &str, prefixes: &mut Vec<String>, suffixes: &mut Vec<String>, path_parts: &mut Vec<String>) {
    if content.is_empty() || content.len() > 200 {
        return;
    }
    // what follows the last placeholder of "{fmt}_exporter", or a plain "_exporter" joined to a name
    let tail = content.rsplit('}').next().unwrap_or_default();
    if tail.starts_with('_') && tail.chars().count() >= 5 && tail.chars().all(is_word) {
        suffixes.push(tail.to_string());
    }
    let head = content.split(['{', '$', '%', '#']).next().unwrap_or_default();
    if head.chars().count() >= 3 && head.ends_with('_') && head.chars().all(is_word) {
        prefixes.push(head.to_string());
    }
    // A folder reached by path: every folder of a glob ("plugins/*.py"), or a path that ends at a
    // folder ("./commands"). "../src/cart.ts" is an import of one file and says nothing about src.
    if content.contains(['/', '*']) || content.starts_with('.') {
        // a pattern, or a template ("./locales/${lang}.js") that reads whichever file the name picks
        let glob = content.contains(['*', '{']);
        let parts: Vec<&str> = content.split(['/', '\\']).filter(|p| !p.is_empty() && !p.starts_with('.')).collect();
        for (i, part) in parts.iter().enumerate() {
            let folder = glob || (i + 1 == parts.len() && !part.contains('.'));
            let part = part.split('.').next().unwrap_or_default();
            if folder && part.chars().count() >= 3 && part.chars().all(|c| is_word(c) || c == '-') {
                path_parts.push(part.to_string());
                if glob {
                    // a pattern reads every file in the folder; a plain path may only copy it
                    path_parts.push(format!("*{part}"));
                }
            }
        }
    }
}

/// The bytes that can start a comment, a string or a regex in this language. Every other byte is
/// plain code, so the scanner steps over it without testing anything.
fn starters(spec: &Spec) -> [bool; 256] {
    let mut hot = [false; 256];
    let mut firsts: Vec<u8> = spec.line_comments.iter().filter_map(|lc| lc.bytes().next()).collect();
    firsts.extend(spec.block_comment.and_then(|(open, _)| open.bytes().next()));
    firsts.extend(spec.quotes.bytes());
    if matches!(spec.name, "Lua" | "Luau") {
        firsts.extend(*b"-[");
    }
    if matches!(spec.name, "JavaScript" | "TypeScript") {
        firsts.push(b'/');
    }
    if spec.name == "Rust" {
        firsts.push(b'r');
    }
    if spec.name == "PHP" {
        firsts.push(b'?');
    }
    if spec.name == "Ruby" {
        firsts.push(b'=');
    }
    for b in firsts {
        hot[b as usize] = true;
    }
    hot
}

/// Text from bytes that were copied from a str and only had whole characters overwritten with spaces.
fn text_of(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

pub fn lex(text: &str, spec: &Spec) -> Lexed {
    let b = text.as_bytes();
    let n = b.len();
    let hot = starters(spec);
    let mut code = b.to_vec();
    let mut refs = b.to_vec();
    let mut prefixes = Vec::new();
    let mut suffixes = Vec::new();
    let mut path_parts = Vec::new();
    let mut in_php = !matches!(spec.name, "PHP");
    let js = matches!(spec.name, "JavaScript" | "TypeScript");
    let rust = spec.name == "Rust";
    let lua = matches!(spec.name, "Lua" | "Luau");
    let php = spec.name == "PHP";
    let ruby = spec.name == "Ruby";
    let mut i = 0;
    while i < n {
        if php && !in_php {
            // plain HTML until the next PHP tag: neither code nor comments, so a // in a URL or an
            // apostrophe in a sentence can't swallow the <?= call after it
            let next = find(b, i, b"<?").unwrap_or(n);
            blank(&mut code, i, next);
            i = next;
            if i < n {
                i += 2;
                i += if b[i..].starts_with(b"php") { 3 } else { usize::from(b[i..].starts_with(b"=")) };
                in_php = true;
            }
            continue;
        }
        let c = b[i];
        if !hot[c as usize] {
            i += 1;
            continue;
        }
        if php && b[i..].starts_with(b"?>") {
            in_php = false;
            i += 2;
            continue;
        }
        if lua {
            let comment = b[i..].starts_with(b"--[");
            if (comment || c == b'[')
                && let Some(end) = lua_long(b, if comment { i + 2 } else { i })
            {
                blank(&mut code, i, end);
                if comment {
                    blank(&mut refs, i, end);
                }
                i = end;
                continue;
            }
        }
        if ruby && c == b'=' && (i == 0 || b[i - 1] == b'\n') && b[i..].starts_with(b"=begin") {
            // =begin ... =end are block comments, but only with both markers at the start of a line
            let after = b.get(i + 6).copied();
            if after.is_none_or(|a| a.is_ascii_whitespace()) {
                let mut at = line_end(b, i);
                let end = loop {
                    if at >= n {
                        break n;
                    }
                    let next = at + 1;
                    let eol = line_end(b, next);
                    if b[next..eol].starts_with(b"=end") && b.get(next + 4).is_none_or(|a| a.is_ascii_whitespace()) {
                        break eol;
                    }
                    at = eol;
                };
                blank(&mut code, i, end);
                blank(&mut refs, i, end);
                i = end;
                continue;
            }
        }
        if let Some((open, close)) = spec.block_comment
            && b[i..].starts_with(open.as_bytes())
        {
            let end = find(b, i + open.len(), close.as_bytes()).map_or(n, |p| p + close.len());
            blank(&mut code, i, end);
            blank(&mut refs, i, end);
            i = end;
            continue;
        }
        if let Some(lc) = spec.line_comments.iter().find(|lc| b[i..].starts_with(lc.as_bytes())) {
            // A # only opens a comment at the start of a word: $# and #[attr] are code.
            let hash = *lc == "#";
            let ok = !hash || ((i == 0 || b[i - 1].is_ascii_whitespace()) && !(php && b.get(i + 1) == Some(&b'[')));
            if ok {
                let mut end = line_end(b, i);
                if php && let Some(close) = memchr::memmem::find(&b[i..end], b"?>") {
                    end = i + close; // a // comment ends where PHP does
                }
                blank(&mut code, i, end);
                blank(&mut refs, i, end);
                i = end;
                continue;
            }
        }
        if rust
            && c == b'r'
            && (i == 0 || !is_ident(b[i - 1]) || (b[i - 1] == b'b' && (i < 2 || !is_ident(b[i - 2]))))
            && let Some(end) = rust_raw(b, i)
        {
            blank(&mut code, i, end);
            i = end;
            continue;
        }
        if spec.quotes.as_bytes().contains(&c) {
            if rust && c == b'\'' {
                match rust_char(b, i) {
                    Some(end) => {
                        blank(&mut code, i, end.min(n));
                        i = end.min(n);
                    }
                    None => i += 1,
                }
                continue;
            }
            let (end, q) = string_end(b, i, spec);
            if end >= i + 2 * q
                && let Ok(content) = std::str::from_utf8(&b[i + q..end - q])
            {
                record(content, &mut prefixes, &mut suffixes, &mut path_parts);
            }
            blank(&mut code, i, end);
            i = end.max(i + 1);
            continue;
        }
        if js
            && c == b'/'
            && let Some(end) = js_regex(b, i)
        {
            blank(&mut code, i, end);
            i = end;
            continue;
        }
        i += 1;
    }
    Lexed { code: text_of(code), refs: text_of(refs), prefixes, path_parts, suffixes }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lang::for_path;

    fn code(file: &str, text: &str) -> String {
        lex(text, for_path(file).unwrap().spec).code
    }

    #[test]
    fn blanks_comments_and_strings_but_keeps_the_shape() {
        let src = "x = \"a # b\"  # note\ny = 'z'\n";
        let out = lex(src, for_path("a.py").unwrap().spec);
        assert_eq!(out.code.len(), src.len());
        assert_eq!(out.code, "x =                \ny =    \n");
        assert_eq!(out.refs, "x = \"a # b\"        \ny = 'z'\n");
    }

    #[test]
    fn ruby_begin_end_blocks_are_comments() {
        // =begin/=end were read as code, so a commented-out def was reported as a dead function
        let out = code("a.rb", "=begin\ndef gone\nend\n=end\ndef keep; end\n");
        assert!(!out.contains("gone"), "{out}");
        assert!(out.contains("keep"), "{out}");
        // only at the start of a line, and an unterminated block runs to the end of the file
        let out = code("a.rb", "x == y\na =~ b\n  =begin\ndef kept; end\n");
        assert!(out.contains("x == y") && out.contains("a =~ b") && out.contains("kept"), "{out}");
        assert!(!code("a.rb", "=begin\ndef gone; end\n").contains("gone"));
    }

    #[test]
    fn python_triple_quotes_span_lines() {
        let out = code("a.py", "def f():\n    \"\"\"doc\nmore { text\n    \"\"\"\n    return 1\n");
        assert_eq!(out.lines().nth(2).unwrap().trim(), "");
        assert!(out.contains("return 1"));
    }

    #[test]
    fn rust_lifetimes_chars_and_raw_strings() {
        let out = code("a.rs", "fn f<'a>(x: &'a str) -> char { let s = r#\"a \" {\"#; '{' }\n");
        assert!(out.contains("fn f<'a>(x: &'a str)"));
        assert_eq!(out.matches('{').count(), 1, "{out}");
    }

    #[test]
    fn rust_char_literal_for_a_quote() {
        // '\'' used to leave the real closing quote unblanked, which then opened a bogus char
        // literal right where "keep()" starts and ate part of the line.
        let out = code("a.rs", "fn f(c: char) -> bool { c == '\\'' }\nfn keep() {}\n");
        assert!(out.contains("fn keep()"), "{out}");
        assert!(!out.contains('\''), "{out}");
    }

    #[test]
    fn js_regex_and_templates() {
        let out =
            code("a.js", "const u = s.replace(/\\/\\//g, 'x'); keep();\nconst t = \x60a $\x7bb} //c\x60; keep2();\n");
        assert!(out.contains("keep()") && out.contains("keep2()"), "{out}");
        assert_eq!(code("a.js", "const half = a / 2; // c\n").trim_end(), "const half = a / 2;");
    }

    #[test]
    fn js_regex_after_more_keywords() {
        // a regex straight after yield/else/do/instanceof/new/await/throw used to be read as
        // division, so its own contents (here a brace) leaked into the "code" view instead of
        // being blanked like every other regex.
        let out = code("a.js", "function* g() { yield /{z}/.test(s); }\n");
        assert_eq!(out.matches('{').count(), 1, "{out}");
        let out = code("a.js", "if (a) { b(); } else /{z}/.test(s);\n");
        assert_eq!(out.matches('{').count(), 1, "{out}");
        // plain division next to those same words must still stay division
        assert_eq!(code("a.js", "const x = f() / 2;\n").trim_end(), "const x = f() / 2;");
    }

    #[test]
    fn lua_long_brackets() {
        let out = lex("local s = [[ if { ]] --[[ gone\n still gone ]] x()\n-- c\n", for_path("a.lua").unwrap().spec);
        assert!(out.code.contains("x()") && !out.code.contains("gone") && !out.code.contains("if"));
        assert!(out.refs.contains("if {") && !out.refs.contains("gone"));
    }

    #[test]
    fn hash_inside_a_word_is_not_a_comment() {
        assert!(code("a.sh", "n=$# ; go\n").contains("go"));
        assert!(code("a.php", "<?php\n#[Route('/x')]\nfunction f() {}\n").contains("#["));
    }

    #[test]
    fn records_dynamic_prefixes_and_paths() {
        let out = lex(
            "getattr(self, 'handle_' + k); glob('./plugins/*.py'); open('../src/cart.ts'); ls('./jobs')\n",
            for_path("a.py").unwrap().spec,
        );
        assert_eq!(out.prefixes, ["handle_"]);
        assert_eq!(out.path_parts, ["plugins", "*plugins", "jobs"]);
    }

    #[test]
    fn php_html_is_not_code_and_a_comment_ends_at_the_tag() {
        // a // in a URL and an apostrophe in a sentence are text, so the calls after them stay visible
        let out = lex(
            "<p>See http://x.com <?= url_helper() ?></p>\n<p>don't <?= other() ?></p>\n<?php // c ?><b><?= f() ?></b>\n",
            for_path("a.php").unwrap().spec,
        );
        for name in ["url_helper()", "other()", "f()"] {
            assert!(out.refs.contains(name) && out.code.contains(name), "{name}: {}", out.code);
        }
        assert!(!out.code.contains("See"), "{}", out.code);
    }

    #[test]
    fn records_name_endings_built_at_run_time() {
        let out =
            lex("getattr(h, f'{fmt}_exporter'); k = name + '_handler'; x = '_id'\n", for_path("a.py").unwrap().spec);
        assert_eq!(out.suffixes, ["_exporter", "_handler"]);
        let out = lex("import(`./locales/${lang}.js`)\n", for_path("a.js").unwrap().spec);
        assert!(out.path_parts.contains(&"locales".to_string()), "{:?}", out.path_parts);
    }

    #[test]
    fn counts_whole_words() {
        assert_eq!(count_word("foo foo_bar afoo foo() 1foo", "foo"), 2);
    }

    #[test]
    fn names_with_non_ascii_letters_are_one_word() {
        // the second letter of dаta_format is Cyrillic
        assert_eq!(count_word("return dаta_format(record)", "dаta_format"), 1);
        assert_eq!(count_word("return résumé_title(name)", "résumé_title"), 1);
        assert_eq!(count_word("résumé_title(x) d_résumé_title", "résumé_title"), 1);
        // a combining accent is part of the name, as \w says
        assert_eq!(count_word("cafe\u{301}() cafe", "cafe\u{301}"), 1);
        assert_eq!(count_word("x = 1·2 + 3_ñ", "ñ"), 0);
        let mut all = Vec::new();
        idents("日本語 = größe — x", |t| all.push(t.to_string()));
        assert_eq!(all, ["日本語", "größe", "x"]);
    }

    #[test]
    fn records_non_ascii_prefixes_and_paths() {
        let out = lex("getattr(self, 'gérer_' + k); glob('./règles/*.py')\n", for_path("a.py").unwrap().spec);
        assert_eq!(out.prefixes, ["gérer_"]);
        assert_eq!(out.path_parts, ["règles", "*règles"]);
    }
}
