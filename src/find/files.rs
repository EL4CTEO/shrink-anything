//! Dead files: a source file whose name nothing else mentions, in a language where files are imported by name.

use crate::candidate::{CandKind, Candidate, Edit, Tier};
use crate::index::Index;
use anyhow::Result;
use std::collections::HashSet;

/// Names a runtime, a framework or a person runs directly.
const ENTRY_STEMS: &[&str] = &[
    "main",
    "page",
    "layout",
    "route",
    "loading",
    "error",
    "not-found",
    "template",
    "default",
    "robots",
    "sitemap",
    "manifest",
    "middleware",
    "proxy",
    "index",
    "app",
    "server",
    "cli",
    "setup",
    "conftest",
    "manage",
    "wsgi",
    "asgi",
    "__init__",
    "__main__",
    "mod",
    "lib",
    "init",
    "build",
    "gulpfile",
    "gruntfile",
    "noxfile",
    "fabfile",
    "tasks",
    "settings",
    "urls",
    "admin",
    "models",
    "views",
    "apps",
    "forms",
    "signals",
    "routes",
    "middleware",
    "config",
    "env",
    "seed",
    "seeds",
    "worker",
    "service-worker",
    "sw",
    "preload",
    "background",
    "content",
    "popup",
    "options",
    "plugin",
    "extension",
    "bootstrap",
    "autoload",
    "application",
    "schema",
    "types",
    "globals",
    "shims",
    "instrumentation",
    "sitecustomize",
    "puma",
    "unicorn",
    "boot",
    "environment",
    "schedule",
    "deploy",
    "icon",
    "apple-icon",
    "opengraph-image",
    "twitter-image",
    "global-error",
    "setupproxy",
    "hooks",
];

/// Folders a framework or a tool loads by convention: what's in them is used without being named.
pub const CONVENTION_DIRS: &[&str] = &[
    "pages",
    "routes",
    "migrations",
    "versions",
    "alembic",
    "management",
    "commands",
    "tasks",
    "plugins",
    "middleware",
    "layouts",
    "stories",
    "theme",
    "themes",
    "cron",
    "jobs",
    "workers",
    "lambda",
    "lambdas",
    "functions",
    "seeds",
    "initializers",
    "controllers",
    "helpers",
    "mailers",
    "channels",
    "composables",
    "templatetags",
    "spiders",
    "migrate",
    "environments",
    "providers",
    "policies",
    "observers",
    "listeners",
    "notifications",
    "console",
    "serverscriptservice",
    "starterplayerscripts",
    "startergui",
    "replicatedfirst",
];

/// Whether a folder name is one a framework loads by convention (Laravel's Console, Roblox's StarterGui).
pub fn is_convention_dir(name: &str) -> bool {
    CONVENTION_DIRS.contains(&name.to_ascii_lowercase().as_str())
}

/// More folders whose files are run or shipped as they are, not imported.
const ENTRY_DIRS: &[&str] = &[
    "bin",
    "scripts",
    "script",
    "tools",
    "public",
    "static",
    "examples",
    "example",
    "docs",
    "benchmarks",
    "bench",
    "benches",
    "pkg",
    "packaging",
    "deploy",
    "deployment",
    "ci",
    "infra",
    "ops",
    "contrib",
    "extras",
    "misc",
    "hack",
    "installer",
    "homebrew",
    "brew",
    "debian",
    "docker",
];

/// A file with one of these loads other files by path.
pub const LOADERS: &[&str] = &[
    "pkgutil",
    "import_module",
    "importlib",
    "readdirSync",
    "readdir(",
    "glob",
    "listdir",
    "require.context",
    "import.meta.glob",
    "Dir[",
    "Dir.glob",
    "scandir",
    "walkdir",
    "GetDescendants",
    "GetChildren",
];

/// The part of a file name other files refer to: Button for Button.ios.js, show for show.blade.php.
fn stem_of(name: &str) -> &str {
    const VARIANTS: &[&str] = &[".ios", ".android", ".web", ".native", ".macos", ".windows", ".blade"];
    let mut stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    while let Some(base) = VARIANTS.iter().find_map(|v| stem.strip_suffix(v)) {
        stem = base;
    }
    stem
}

/// payment_processor and payment-processor, written the way a class is: PaymentProcessor (compared
/// without regard to case), because Ruby's autoloader and many frameworks turn one into the other.
fn class_form(stem: &str) -> Option<String> {
    stem.contains(['_', '-']).then(|| stem.replace(['_', '-'], ""))
}

fn parent(dir: &str) -> &str {
    dir.rsplit_once('/').map_or("", |(up, _)| up)
}

/// Whether a file's folder, or any folder above it, holds code that loads files by path. A loader at the
/// very top of the repo (a build script that globs) only counts for the files next to it and one level down.
pub fn under_loader(loader_dirs: &HashSet<&str>, dir: &str) -> bool {
    let mut at = dir;
    loop {
        if loader_dirs.contains(at) && (!at.is_empty() || !dir.contains('/')) {
            return true;
        }
        if at.is_empty() {
            return false;
        }
        at = parent(at);
    }
}

pub fn find(ix: &Index) -> Result<Vec<Candidate>> {
    let loader_dirs: HashSet<&str> = ix
        .files
        .iter()
        .filter(|f| f.entry.lang.is_some() && LOADERS.iter().any(|m| f.refs().contains(m)))
        .map(|f| f.entry.dir())
        .collect();
    let mut wanted: Vec<(usize, String)> = Vec::new();
    for (fi, file) in ix.files.iter().enumerate() {
        let e = &file.entry;
        let Some(lang) = e.lang else { continue };
        if !lang.spec.file_refs || e.test || e.generated {
            continue;
        }
        let stem = stem_of(e.name());
        let lower = stem.to_ascii_lowercase();
        let entry_name = ENTRY_STEMS.contains(&lower.as_str())
            || stem.starts_with(['.', '+', '_', '$', '['])
            || [".config", ".setup", ".server", ".client", ".stories", ".worker", ".d", ".bench", ".benchmark", ".e2e"]
                .iter()
                .any(|s| lower.ends_with(s))
            || ["config", "rc"].iter().any(|s| lower.ends_with(s));
        let entry_dir = e.dir().split('/').any(|part| ENTRY_DIRS.contains(&part) || is_convention_dir(part));
        let script = e.text.starts_with("#!") || e.text.contains("__name__");
        if stem.len() < 3 || entry_name || entry_dir || script {
            continue;
        }
        wanted.push((fi, stem.to_string()));
    }
    // each file is looked for by its stem and, when it has one, by its class form
    let mut needles: Vec<String> = Vec::new();
    let mut slots: Vec<(usize, Option<usize>)> = Vec::new();
    for (_, stem) in &wanted {
        let alt = class_form(stem).map(|alt| {
            needles.push(alt);
            needles.len() - 1
        });
        needles.push(stem.clone());
        slots.push((needles.len() - 1, alt));
    }
    let hits = ix.search(&needles)?;
    let mut out = Vec::new();
    for ((fi, stem), (plain, alt)) in wanted.iter().zip(&slots) {
        let named_elsewhere = |n: usize| hits[n].files.iter().any(|f| *f as usize != *fi);
        if named_elsewhere(*plain) || alt.is_some_and(named_elsewhere) {
            continue; // another file names it
        }
        let file = &ix.files[*fi];
        let e = &file.entry;
        let dir = e.dir();
        let risk = if dir.is_empty() {
            Some("at the top of the repo, where files are often run by hand")
        } else if dir.split('/').any(|part| ix.path_names.contains(part)) {
            Some("in a folder that code reaches by path")
        } else if under_loader(&loader_dirs, dir) {
            Some("next to code that loads files by path")
        } else if file.entry.lang.is_some_and(|l| ix.lib.is(l.spec.name)) {
            Some("part of a library: its users aren't in this repo")
        } else if hits[*plain].docs || alt.is_some_and(|a| hits[a].docs) {
            Some("named in a doc, so it may be run or kept on purpose")
        } else {
            None
        };
        let why = match risk {
            Some(risk) => format!("no other file mentions {stem}, but it is {risk}"),
            None => format!("no other file mentions {stem}"),
        };
        out.push(Candidate {
            id: format!("file:{}", e.rel),
            kind: CandKind::File,
            tier: if risk.is_some() { Tier::Risky } else { Tier::Safe },
            name: e.name().to_string(),
            path: e.rel.clone(),
            line: 0,
            lines: file.line_count(),
            bytes: 0,
            why,
            edits: vec![Edit::Delete { path: e.rel.clone() }],
        });
    }
    Ok(out)
}
