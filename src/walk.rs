//! Reads the project: which files are code, which are config that can mention code, which to leave alone.

use crate::lang::{self, Lang};
use anyhow::Result;
use ignore::WalkBuilder;
use std::path::Path;

/// Bigger files are data or bundles.
const MAX_BYTES: u64 = 2 * 1024 * 1024;

const SKIP_DIRS: &[&str] = &[
    ".git",
    ".shrink",
    ".hg",
    ".svn",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".tox",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".gradle",
    "Pods",
    ".dart_tool",
    ".idea",
    ".vscode",
    "third_party",
    ".fast",
    ".cache",
    "bower_components",
    ".terraform",
    ".turbo",
    ".parcel-cache",
    "DerivedData",
];

/// Build output, or a folder of our own code (`src/env/`, `lib/build/`): skipped only where a project's
/// build output goes, next to its manifest, because skipping real code hides what that code uses.
const OUTPUT_DIRS: &[&str] = &["target", "dist", "build", "out", "vendor", "env", "coverage", "obj"];

/// A file that says "a project lives in this folder".
const PROJECT_FILES: &[&str] = &[
    "package.json",
    "Cargo.toml",
    "pyproject.toml",
    "setup.py",
    "go.mod",
    "composer.json",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "Gemfile",
    "mix.exs",
    "pubspec.yaml",
    "CMakeLists.txt",
    "Makefile",
    "requirements.txt",
    "Pipfile",
    "setup.cfg",
];

fn skipped_dir(e: &ignore::DirEntry) -> bool {
    if !e.file_type().is_some_and(|t| t.is_dir()) {
        return false;
    }
    let name = e.file_name().to_string_lossy();
    if SKIP_DIRS.contains(&name.as_ref()) {
        return true;
    }
    // a virtualenv is a virtualenv wherever it is
    if e.path().join("pyvenv.cfg").is_file() {
        return true;
    }
    OUTPUT_DIRS.contains(&name.as_ref()) && (e.depth() == 1 || e.path().parent().is_some_and(has_project_file))
}

/// Whether a folder holds the manifest of a project.
fn has_project_file(dir: &Path) -> bool {
    if PROJECT_FILES.iter().any(|f| dir.join(f).is_file()) {
        return true;
    }
    std::fs::read_dir(dir).is_ok_and(|rd| {
        rd.flatten().any(|e| {
            let name = e.file_name().to_string_lossy().to_ascii_lowercase();
            [".csproj", ".fsproj", ".vbproj", ".sln", ".gemspec"].iter().any(|ext| name.ends_with(ext))
        })
    })
}

const LOCKFILES: &[&str] = &[
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lock",
    "bun.lockb",
    "Cargo.lock",
    "poetry.lock",
    "uv.lock",
    "go.sum",
    "composer.lock",
    "Gemfile.lock",
    "Pipfile.lock",
    "pubspec.lock",
    "flake.lock",
    "npm-shrinkwrap.json",
    "mix.lock",
];

/// Files that aren't code we understand, but can name a function, a file or a package.
const TEXT_EXTS: &[&str] = &[
    "phtml",
    "inc",
    "module",
    "pyx",
    "pxd",
    "rhtml",
    "handlebars",
    "jsp",
    "asp",
    "asm",
    "s",
    "mtl",
    "gltf",
    "atlas",
    "styl",
    "liquid",
    "njk",
    "coffee",
    "gyp",
    "gypi",
    "webmanifest",
    "tex",
    "heex",
    "aspx",
    "qmd",
    "ru",
    "env",
    "json",
    "jsonc",
    "json5",
    "yaml",
    "yml",
    "toml",
    "ini",
    "cfg",
    "conf",
    "xml",
    "html",
    "htm",
    "vue",
    "svelte",
    "astro",
    "css",
    "scss",
    "sass",
    "less",
    "ps1",
    "bat",
    "cmd",
    "mk",
    "cmake",
    "gradle",
    "properties",
    "tpl",
    "tmpl",
    "j2",
    "jinja",
    "jinja2",
    "erb",
    "ejs",
    "hbs",
    "mustache",
    "twig",
    "pug",
    "haml",
    "slim",
    "graphql",
    "gql",
    "proto",
    "sql",
    "tf",
    "nix",
    "plist",
    "csproj",
    "fsproj",
    "vbproj",
    "sln",
    "vcxproj",
    "props",
    "targets",
    "unity",
    "prefab",
    "asset",
    "ipynb",
    "mdx",
    "razor",
    "cshtml",
    "xaml",
    "storyboard",
    "xib",
    "pro",
    "cabal",
    "podspec",
    "bazel",
    "bzl",
    "service",
    "desktop",
    "in",
    "r",
    "jl",
    "scala",
    "clj",
    "hs",
    "ml",
    "zig",
    "nim",
    "pl",
    "pm",
    "groovy",
    "vb",
    "fs",
    "m",
    "mm",
    "sol",
    "erl",
    "cr",
    "d",
    "v",
    "gd",
    "gdshader",
    "tscn",
    "tres",
    "rbxlx",
    "rbxmx",
    "project",
];

const TEXT_NAMES: &[&str] = &[
    "Dockerfile",
    "Makefile",
    "makefile",
    "GNUmakefile",
    "CMakeLists.txt",
    "Procfile",
    "Justfile",
    "justfile",
    "Jenkinsfile",
    "Vagrantfile",
    "Pipfile",
    "MANIFEST.in",
    "BUILD",
    "WORKSPACE",
    "Brewfile",
    "Caddyfile",
    "Tiltfile",
    "go.mod",
    ".babelrc",
    ".eslintrc",
    ".prettierrc",
    ".npmrc",
    ".env.example",
];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Role {
    /// A language from the table: we find definitions in it.
    Source,
    /// Anything else that can mention a name.
    Text,
    /// Prose. It can name an image, but mentioning a function there doesn't make the function used.
    Doc,
}

/// A file that's shipped as it is: an image, a font, a sound. Never read, only weighed.
pub struct Asset {
    pub rel: String,
    pub bytes: u64,
}

pub struct Walked {
    pub files: Vec<FileEntry>,
    pub assets: Vec<Asset>,
}

const ASSET_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "svg", "tif", "tiff", "psd", "heic", "mp3", "wav",
    "ogg", "flac", "m4a", "aac", "opus", "mp4", "webm", "mov", "avi", "mkv", "ttf", "otf", "woff", "woff2", "eot",
    "pdf", "zip", "gz", "7z", "rar", "glb", "fbx", "obj", "blend", "ktx", "ktx2", "dds", "tga", "riv", "lottie",
];

const DOC_EXTS: &[&str] = &["md", "markdown", "rst", "txt", "adoc"];

pub fn is_asset(rel: &str) -> bool {
    rel.rsplit_once('.').is_some_and(|(_, ext)| ASSET_EXTS.contains(&ext.to_ascii_lowercase().as_str()))
}

pub struct FileEntry {
    /// Not valid UTF-8: `text` is a lossy reading, good for finding names and nothing else.
    pub lossy: bool,
    /// Path from the project root, with forward slashes.
    pub rel: String,
    pub lang: Option<&'static Lang>,
    pub role: Role,
    pub text: String,
    pub test: bool,
    pub generated: bool,
}

impl FileEntry {
    pub fn name(&self) -> &str {
        self.rel.rsplit('/').next().unwrap_or(&self.rel)
    }

    pub fn dir(&self) -> &str {
        self.rel.rsplit_once('/').map_or("", |(dir, _)| dir)
    }

    /// Declares dependencies: a mention in here isn't a use.
    pub fn manifest(&self) -> bool {
        let name = self.name();
        matches!(
            name,
            "package.json" | "Cargo.toml" | "pyproject.toml" | "setup.py" | "setup.cfg" | "Pipfile" | "go.mod"
        ) || is_requirements(name) && is_requirements_path(&self.rel)
    }
}

/// A requirements file, unless it sits in the docs: docs/ref/models/constraints.txt is prose.
pub fn is_requirements_path(rel: &str) -> bool {
    let (dir, name) = rel.rsplit_once('/').unwrap_or(("", rel));
    is_requirements(name)
        && !dir.split('/').any(|p| matches!(p.to_ascii_lowercase().as_str(), "doc" | "docs" | "documentation"))
}

pub fn is_requirements(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".txt") && (lower.starts_with("requirements") || lower.starts_with("constraints"))
        || lower.ends_with(".txt") && lower.contains("requirements")
}

pub fn is_test(rel: &str) -> bool {
    const DIRS: &[&str] = &[
        "test",
        "tests",
        "__tests__",
        "spec",
        "specs",
        "testing",
        "e2e",
        "fixtures",
        "testdata",
        "mocks",
        "__mocks__",
        "androidtest",
        "unittest",
        "unittests",
        "integration_tests",
        "cypress",
        "playwright",
    ];
    let (dir, name) = rel.rsplit_once('/').unwrap_or(("", rel));
    if dir.split('/').any(|part| DIRS.contains(&part.to_ascii_lowercase().as_str())) {
        return true;
    }
    let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    let lower = stem.to_ascii_lowercase();
    lower.starts_with("test_")
        || lower == "conftest"
        || matches!(stem, "tests" | "test")
        || [
            "_test",
            "_tests",
            "_spec",
            ".test",
            ".spec",
            "-test",
            "-spec",
            ".test-d",
            ".spec-d",
            ".cy",
            ".e2e",
            ".bench",
            ".benchmark",
        ]
        .iter()
        .any(|s| lower.ends_with(s))
        || ["Test", "Tests", "Spec", "IT"].iter().any(|s| stem.len() > s.len() && stem.ends_with(s))
}

fn is_generated(rel: &str, text: &str) -> bool {
    const SUFFIXES: &[&str] = &[
        ".d.ts",
        ".d.mts",
        ".d.cts",
        ".min.js",
        ".min.css",
        ".pb.go",
        "_pb2.py",
        "_pb2_grpc.py",
        ".g.dart",
        ".freezed.dart",
        ".designer.cs",
        ".g.cs",
    ];
    if SUFFIXES.iter().any(|s| rel.ends_with(s)) || rel.contains(".generated.") || rel.contains("/generated/") {
        return true;
    }
    let head: String = text.chars().take(600).collect::<String>().to_ascii_lowercase();
    ["do not edit", "@generated", "auto-generated", "autogenerated", "code generated", "automatically generated"]
        .iter()
        .any(|m| head.contains(m))
        || text.lines().take(20).any(|l| l.len() > 3000)
}

fn role_of(rel: &str) -> Option<(Role, Option<&'static Lang>)> {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    if LOCKFILES.contains(&name) {
        return None;
    }
    if let Some(lang) = lang::for_path(rel) {
        return Some((Role::Source, Some(lang)));
    }
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    let text = TEXT_EXTS.contains(&ext.as_str())
        || TEXT_NAMES.iter().any(|n| name == *n || name.starts_with(&format!("{n}.")))
        || is_requirements_path(rel)
        || (name.starts_with('.') && (name.ends_with("rc") || name.ends_with("ignore")));
    if text {
        return Some((Role::Text, None));
    }
    DOC_EXTS.contains(&ext.as_str()).then_some((Role::Doc, None))
}

/// What the walker found: a file to weigh, or a file to read.
enum Found {
    Asset(Asset),
    File(FileEntry),
}

/// A file with no extension that starts with #! (bin/cli, .husky/pre-commit) runs code that names packages.
fn may_be_script(rel: &str, path: &Path) -> bool {
    use std::io::Read;
    let name = rel.rsplit('/').next().unwrap_or(rel);
    if name.contains('.') && !rel.starts_with(".husky/") {
        return false;
    }
    let mut head = [0u8; 2];
    std::fs::File::open(path).and_then(|mut f| f.read_exact(&mut head)).is_ok()
        && (&head == b"#!" || rel.starts_with(".husky/"))
}

/// Classifies one directory entry and, for a file we read, reads it. Runs on the walker's own threads, so
/// listing folders and reading files overlap instead of one waiting for the other.
fn visit(root: &Path, entry: std::result::Result<ignore::DirEntry, ignore::Error>) -> Option<Found> {
    let entry = entry.ok()?;
    if !entry.file_type().is_some_and(|t| t.is_file()) {
        return None;
    }
    let rel = crate::util::forward_slashes(entry.path().strip_prefix(root).ok()?);
    let bytes = entry.metadata().map_or(u64::MAX, |m| m.len());
    if is_asset(&rel) {
        return Some(Found::Asset(Asset { rel, bytes }));
    }
    let known = role_of(&rel);
    if bytes > MAX_BYTES || known.is_none() && !may_be_script(&rel, entry.path()) {
        return None;
    }
    let raw = std::fs::read(entry.path()).ok()?;
    let (role, lang) = known.unwrap_or((Role::Text, None));
    let (text, role, lang, lossy) = match String::from_utf8(raw) {
        Ok(text) => (text, role, lang, false),
        // Not UTF-8 (latin-1 source, say): it can still mention names, so it keeps them alive. It is
        // never edited, because its bytes are not the text we would cut from.
        Err(e) => (
            String::from_utf8_lossy(e.as_bytes()).into_owned(),
            if role == Role::Doc { role } else { Role::Text },
            None,
            true,
        ),
    };
    let test = is_test(&rel);
    let generated = is_generated(&rel, &text);
    Some(Found::File(FileEntry { lossy, rel, lang, role, text, test, generated }))
}

pub fn walk(root: &Path) -> Result<Walked> {
    // Inside a git repo, ignore files apply up to the repo root. Outside one, only the project's own:
    // a stray ~/.gitignore must not hide the whole project.
    let in_repo = root.ancestors().any(|dir| dir.join(".git").exists());
    let walker = WalkBuilder::new(root)
        .hidden(false)
        .require_git(in_repo)
        .parents(in_repo)
        .filter_entry(|e| !skipped_dir(e))
        .build_parallel();
    let (tx, rx) = std::sync::mpsc::channel();
    walker.run(|| {
        let tx = tx.clone();
        Box::new(move |entry| {
            if let Some(found) = visit(root, entry) {
                // the receiver below lives until every walker thread is done
                let _ = tx.send(found);
            }
            ignore::WalkState::Continue
        })
    });
    drop(tx);
    let mut files: Vec<FileEntry> = Vec::new();
    let mut assets: Vec<Asset> = Vec::new();
    for found in rx {
        match found {
            Found::Asset(a) => assets.push(a),
            Found::File(f) => files.push(f),
        }
    }
    // threads finish in any order: sort, so every run sees the project the same way
    files.sort_unstable_by(|a, b| a.rel.cmp(&b.rel));
    assets.sort_unstable_by(|a, b| a.rel.cmp(&b.rel));
    Ok(Walked { files, assets })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_tests() {
        for rel in [
            "tests/a.py",
            "src/test_x.py",
            "a/b_test.go",
            "x.spec.ts",
            "src/__tests__/a.js",
            "FooTest.java",
            "conftest.py",
        ] {
            assert!(is_test(rel), "{rel}");
        }
        for rel in ["src/a.py", "latest.py", "contest.js", "Test.java", "src/attest/x.rs"] {
            assert!(!is_test(rel), "{rel}");
        }
    }

    #[test]
    fn knows_roles() {
        assert_eq!(role_of("src/a.py").unwrap().0, Role::Source);
        assert_eq!(role_of("package.json").unwrap().0, Role::Text);
        assert_eq!(role_of("Dockerfile.prod").unwrap().0, Role::Text);
        assert_eq!(role_of("requirements-dev.txt").unwrap().0, Role::Text);
        assert!(role_of("package-lock.json").is_none());
        assert_eq!(role_of("README.md").unwrap().0, Role::Doc);
        assert!(role_of("data.bin").is_none());
        assert!(is_asset("img/Logo.PNG") && !is_asset("src/a.py"));
    }

    #[test]
    fn knows_generated() {
        assert!(is_generated("a.d.ts", ""));
        // declaration files for ESM/CJS TypeScript have no header, so they were reported as dead code
        assert!(is_generated("types/a.d.mts", "") && is_generated("a.d.cts", ""));
        assert!(!is_generated("a.mts", "") && !is_generated("a.cts", ""));
        assert!(is_generated("a.go", "// Code generated by protoc. DO NOT EDIT.\npackage a\n"));
        assert!(!is_generated("a.go", "package a\n"));
    }
}
