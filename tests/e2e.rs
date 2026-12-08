//! Runs the real binary on a real (tiny) project. Needs python on PATH, as CI has.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_shrink-anything");

const LIB: &str = "import os\n\n\ndef used():\n    return 1\n\n\ndef dead_one():\n    return os.getcwd()\n\n\ndef secretly_used():\n    return 3\n\n\ndef dead_two():\n    return dead_one()\n";

/// One test reaches secretly_used through a name it reads from a data file: nothing in the code mentions it.
const TESTS: &str = "import unittest\n\nimport lib\n\n\nclass T(unittest.TestCase):\n    def test_used(self):\n        self.assertEqual(lib.used(), 1)\n\n    def test_by_name(self):\n        name = open('names.dat').read().strip()\n        self.assertEqual(getattr(lib, name)(), 3)\n";

struct Project(PathBuf);

impl Project {
    fn new(tag: &str) -> Project {
        let dir = std::env::temp_dir().join(format!("shrink-anything-e2e-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("lib.py"), LIB).unwrap();
        fs::write(dir.join("test_lib.py"), TESTS).unwrap();
        fs::write(dir.join("names.dat"), "secretly_used\n").unwrap();
        Project(dir)
    }

    fn run(&self, args: &[&str]) -> (bool, String) {
        let out = Command::new(BIN).arg("-C").arg(&self.0).args(args).env("NO_COLOR", "1").output().unwrap();
        (
            out.status.success(),
            format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)),
        )
    }

    fn read(&self, rel: &str) -> String {
        fs::read_to_string(self.0.join(rel)).unwrap()
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn python() -> bool {
    Command::new("python")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[test]
fn cut_keeps_what_passes_puts_back_what_breaks_and_undo_restores() {
    if !python() {
        eprintln!("skipped: no python");
        return;
    }
    let p = Project::new("cut");

    let (ok, json) = p.run(&["scan", "--json"]);
    assert!(ok, "{json}");
    let scan: serde_json::Value = serde_json::from_str(&json).unwrap();
    let names: Vec<&str> = scan["candidates"].as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap()).collect();
    assert!(names.contains(&"dead_two") && names.contains(&"secretly_used"), "{names:?}");
    assert!(
        !names.contains(&"used") && !names.contains(&"dead_one"),
        "dead_one is still called by dead_two: {names:?}"
    );

    let (ok, out) = p.run(&["cut", "--", "python", "-m", "unittest"]);
    assert!(ok, "{out}");
    let lib = p.read("lib.py");
    assert!(!lib.contains("dead_two"), "{lib}");
    assert!(!lib.contains("dead_one"), "orphaned by the first round, cut in the second:\n{lib}");
    assert!(lib.contains("def secretly_used"), "the test that calls it by name put it back:\n{lib}");
    assert!(!lib.contains("import os"), "its only user went:\n{lib}");
    assert!(lib.contains("def used"));
    assert!(out.contains("put back") && out.contains("2 tests still run and pass"), "{out}");
    assert_eq!(p.read("test_lib.py"), TESTS, "tests are never touched");

    let (ok, out) = p.run(&["verify"]);
    assert!(ok, "{out}");
    let (ok, out) = p.run(&["report"]);
    assert!(ok && out.contains("| lines | 29 | 18 | **-38%** |"), "{out}");
    assert!(p.read(".shrink/report.svg").starts_with("<svg"));

    let (ok, out) = p.run(&["undo"]);
    assert!(ok, "{out}");
    assert_eq!(p.read("lib.py"), LIB, "undo is exact");
}

#[test]
fn a_check_that_already_fails_proves_nothing() {
    if !python() {
        return;
    }
    let p = Project::new("red");
    fs::write(p.0.join("names.dat"), "no_such_function\n").unwrap();
    let (ok, out) = p.run(&["cut", "--", "python", "-m", "unittest"]);
    assert!(!ok && out.contains("fails before any change"), "{out}");
    assert_eq!(p.read("lib.py"), LIB);
}

#[test]
fn verify_fails_when_tests_stop_running() {
    if !python() {
        return;
    }
    let p = Project::new("fewer");
    let (ok, out) = p.run(&["cut", "--", "python", "-m", "unittest"]);
    assert!(ok, "{out}");
    // someone "fixes" a failure by deleting a test
    fs::write(p.0.join("test_lib.py"), TESTS.split("    def test_by_name").next().unwrap()).unwrap();
    let (ok, out) = p.run(&["verify"]);
    assert!(!ok && out.contains("1 tests, 2 before"), "{out}");
}

/// Issue 1: a called function whose name has a non-ASCII letter was reported dead and cut.
#[test]
fn names_with_non_ascii_letters_are_not_cut_while_called() {
    let p = Project::new("unicode");
    // the а in dаta_format is Cyrillic U+0430
    fs::write(
        p.0.join("app.py"),
        "def dаta_format(record):\n    return {\"id\": record}\n\n\ndef build(record):\n    return dаta_format(record)\n\n\ndef ünused():\n    return 0\n",
    )
    .unwrap();
    fs::write(
        p.0.join("names.py"),
        "def résumé_title(name):\n    return name.title()\n\n\ndef show(name):\n    return résumé_title(name)\n",
    )
    .unwrap();
    let (ok, json) = p.run(&["scan", "--all", "--json"]);
    assert!(ok, "{json}");
    let scan: serde_json::Value = serde_json::from_str(&json).unwrap();
    let names: Vec<&str> = scan["candidates"].as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap()).collect();
    assert!(!names.contains(&"dаta_format") && !names.contains(&"résumé_title"), "still called: {names:?}");
    assert!(names.contains(&"build") && names.contains(&"show"), "nothing calls these: {names:?}");
}

fn candidates(json: &str) -> Vec<serde_json::Value> {
    serde_json::from_str::<serde_json::Value>(json).unwrap()["candidates"].as_array().unwrap().clone()
}

/// A name that only a doc mentions is not used, but it is not safe to cut either: someone wrote it down.
#[test]
fn a_name_in_the_docs_needs_review_instead_of_being_safe() {
    let p = Project::new("docs");
    fs::create_dir_all(p.0.join("docs")).unwrap();
    fs::write(
        p.0.join("docs/COVERAGE.md"),
        "# Coverage\n\n- `dead_two`: unused on purpose\n- dead_on is a prefix, not a match\n",
    )
    .unwrap();
    let (ok, json) = p.run(&["scan", "--all", "--json"]);
    assert!(ok, "{json}");
    let found = candidates(&json);
    let two = found.iter().find(|c| c["name"] == "dead_two").expect("still listed");
    assert_eq!(two["tier"], "risky");
    assert!(two["why"].as_str().unwrap().contains("docs/COVERAGE.md"), "{two}");
    let other = found.iter().find(|c| c["name"] == "secretly_used").unwrap();
    assert_eq!(other["tier"], "safe", "not named in any doc");

    if python() {
        let (ok, out) = p.run(&["cut", "--", "python", "-m", "unittest"]);
        assert!(ok, "{out}");
        assert!(p.read("lib.py").contains("def dead_two"), "needs review, so cut leaves it");
    }
}

#[test]
fn excluded_paths_are_never_reported_or_edited() {
    let p = Project::new("exclude");
    let frozen = "def frozen_dead():\n    return 1\n";
    fs::create_dir_all(p.0.join("frozen")).unwrap();
    fs::write(p.0.join("frozen/old.py"), frozen).unwrap();
    let in_scan = |args: &[&str]| {
        let (ok, json) = p.run(args);
        assert!(ok, "{json}");
        candidates(&json)
            .iter()
            .map(|c| format!("{}:{}", c["path"].as_str().unwrap(), c["name"].as_str().unwrap()))
            .collect::<Vec<_>>()
    };
    // the whole file is dead, so it is one file candidate
    assert!(in_scan(&["scan", "--json"]).iter().any(|c| c.starts_with("frozen/old.py")));
    let names = in_scan(&["scan", "--json", "--exclude", "frozen/", "--exclude", "*_nothing.py"]);
    assert!(
        !names.iter().any(|c| c.starts_with("frozen/")) && names.iter().any(|c| c.ends_with(":dead_two")),
        "{names:?}"
    );

    let (ok, out) = p.run(&["scan", "--json", "--exclude", "{a"]);
    assert!(!ok && out.contains("bad --exclude pattern"), "{out}");

    if python() {
        let (ok, out) =
            p.run(&["cut", "--exclude", "frozen/", "--exclude", "test_*.py", "--", "python", "-m", "unittest"]);
        assert!(ok, "{out}");
        assert_eq!(p.read("frozen/old.py"), frozen, "excluded file is untouched");
        assert!(!p.read("lib.py").contains("dead_two"), "the rest is still cut");
        // the choice is remembered for the commands that scan again
        let (ok, json) = p.run(&["scan", "--json"]);
        assert!(ok && !json.contains("frozen/old.py"), "{json}");
    }
}

#[test]
fn an_excluded_file_still_counts_as_a_user() {
    let p = Project::new("exclude-user");
    fs::write(p.0.join("helper.py"), "def only_frozen_calls_me():\n    return 2\n").unwrap();
    fs::write(p.0.join("frozen.py"), "import helper\n\n\ndef entry():\n    return helper.only_frozen_calls_me()\n")
        .unwrap();
    let (ok, json) = p.run(&["scan", "--json", "--exclude", "frozen.py"]);
    assert!(ok, "{json}");
    let names: Vec<_> = candidates(&json).iter().map(|c| c["name"].as_str().unwrap().to_string()).collect();
    assert!(!names.contains(&"only_frozen_calls_me".to_string()), "{names:?}");
}

/// Candidate ids of a scan, for "is this named in the report" checks.
fn ids(p: &Project) -> Vec<String> {
    let (ok, json) = p.run(&["scan", "--all", "--json"]);
    assert!(ok, "{json}");
    candidates(&json).iter().map(|c| c["id"].as_str().unwrap().to_string()).collect()
}

fn write(p: &Project, rel: &str, text: impl AsRef<[u8]>) {
    let path = p.0.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

/// Files that something reaches without writing their file name: a Ruby class by its constant, a view
/// by its dotted name, a React Native screen by the name without .ios.
#[test]
fn files_reached_by_constant_view_name_or_platform_are_not_dead() {
    let p = Project::new("file-names");
    write(&p, "src/payment_processor.rb", "class PaymentProcessor\n  def self.call\n    1\n  end\nend\n");
    write(&p, "src/checkout.rb", "def checkout\n  PaymentProcessor.call\nend\n");
    write(&p, "src/orphan_thing.rb", "class OrphanThing\n  def go\n    2\n  end\nend\n");
    write(&p, "ui/Button.ios.js", "export default function Button() { return 1 }\n");
    write(&p, "ui/screen.js", "import Button from './Button'\nexport const screen = () => Button()\n");
    write(&p, "resources/views/show.blade.php", "<h1>{{ $post }}</h1>\n");
    write(&p, "resources/routes.php", "<?php\nfunction show_post() { return view('posts.show'); }\n");
    let found = ids(&p);
    let has = |id: &str| found.iter().any(|f| f == id);
    assert!(!has("file:src/payment_processor.rb"), "{found:?}");
    assert!(!has("file:ui/Button.ios.js"), "{found:?}");
    assert!(!has("file:resources/views/show.blade.php"), "{found:?}");
    assert!(has("file:src/orphan_thing.rb"), "a file nobody names is still found: {found:?}");
}

/// Code that is read but not UTF-8, a folder that merely happens to be called env, and a script with no
/// extension all use things: a dependency or a helper they name must not look unused.
#[test]
fn what_odd_files_and_folders_use_stays() {
    let p = Project::new("odd-files");
    write(
        &p,
        "package.json",
        r#"{
  "name": "x",
  "private": true,
  "dependencies": {
    "left-pad": "1.3.0",
    "commander": "12.0.0",
    "unused-thing": "1.0.0",
    "@emotion/react": "11.0.0",
    "@mui/material": "5.0.0"
  }
}
"#,
    );
    write(&p, "src/legacy.js", b"// caf\xe9\nconst pad = require('left-pad');\n");
    write(&p, "bin/cli", "#!/usr/bin/env node\nrequire('commander');\n");
    write(&p, "src/env/index.js", "import { slugify } from '../utils/slugify';\nexport const env = slugify('x');\n");
    write(&p, "src/utils/slugify.js", "export function slugify(s) { return s; }\n");
    let found = ids(&p);
    let has = |id: &str| found.iter().any(|f| f.ends_with(id));
    assert!(!has(":left-pad"), "named in a latin-1 file: {found:?}");
    assert!(!has(":commander"), "named in an extensionless script: {found:?}");
    assert!(!has(":@emotion/react"), "a peer of @mui/material: {found:?}");
    assert!(has(":unused-thing"), "still found: {found:?}");
    assert!(!found.iter().any(|f| f == "file:src/utils/slugify.js"), "src/env is code, not build output: {found:?}");
}

/// A virtualenv is not the project, wherever it sits and whatever manifest is beside it.
#[test]
fn a_virtualenv_is_not_scanned() {
    let p = Project::new("venv");
    write(&p, "backend/requirements.txt", "flask\n");
    write(&p, "backend/env/pyvenv.cfg", "home = /usr/bin\n");
    write(&p, "backend/env/lib/site-packages/foo/util.py", "def helper():\n    return 1\n");
    write(&p, "backend/app.py", "print('hi')\n");
    let found = ids(&p);
    assert!(!found.iter().any(|f| f.contains("site-packages")), "{found:?}");
}

/// After a cut is killed, undo puts its files back and leaves the last finished run alone.
#[test]
fn undo_after_a_killed_cut_does_not_undo_the_run_before_it() {
    let p = Project::new("killed");
    let (ok, out) = p.run(&["cut", "--", "python", "-c", "pass"]);
    assert!(ok, "{out}");
    let finished = p.read("lib.py");
    // a second cut that never got to say it was done: its journal is there, the state doesn't know it
    let undo = p.0.join(".shrink/undo/2");
    fs::create_dir_all(&undo).unwrap();
    fs::write(undo.join("lib.py"), "ORIGINAL\n").unwrap();
    fs::write(undo.join("unfinished.shrink-journal"), r#"{"lib.py":true}"#).unwrap();
    let (_, status) = p.run(&["status"]);
    assert!(status.contains("interrupted"), "{status}");
    let (ok, out) = p.run(&["undo"]);
    assert!(ok, "{out}");
    assert_eq!(p.read("lib.py"), "ORIGINAL\n");
    let (_, status) = p.run(&["status"]);
    assert!(!status.contains("interrupted"), "{status}");
    assert!(!status.contains("undone"), "the finished run must stay: {status}");
    assert_ne!(finished, "ORIGINAL\n");
}

/// A docs page called constraints.txt is prose, and a go.mod replace line is not a dependency.
#[test]
fn prose_and_replace_lines_are_not_dependencies() {
    let p = Project::new("not-deps");
    write(
        &p,
        "docs/ref/constraints.txt",
        "Constraints\n===========\n\nA constraint is a rule.\ntimespan is a word here.\n",
    );
    write(&p, "go.mod", "module x\n\ngo 1.22\n\nrequire github.com/a/b v1.0.0\n\nreplace github.com/a/b => ../b\n");
    let (ok, json) = p.run(&["scan", "--all", "--json"]);
    assert!(ok, "{json}");
    let v: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(v["metrics"]["deps"], 1, "{json}");
    assert!(!json.contains("constraints.txt"), "{json}");
}

fn mcp(dir: &Path, messages: &[serde_json::Value]) -> Vec<serde_json::Value> {
    let mut child =
        Command::new(BIN).arg("mcp").current_dir(dir).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    {
        let mut stdin = child.stdin.take().unwrap();
        for m in messages {
            writeln!(stdin, "{m}").unwrap();
        }
    }
    let out = child.wait_with_output().unwrap();
    String::from_utf8_lossy(&out.stdout).lines().map(|l| serde_json::from_str(l).unwrap()).collect()
}

#[test]
fn mcp_scans_and_cuts() {
    if !python() {
        return;
    }
    let p = Project::new("mcp");
    let call = |id: u32, name: &str, args: serde_json::Value| serde_json::json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": name, "arguments": args } });
    let replies = mcp(
        &p.0,
        &[
            serde_json::json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
            call(2, "shrink_scan", serde_json::json!({})),
            call(3, "shrink_cut", serde_json::json!({ "check": ["python", "-m", "unittest"] })),
            call(4, "shrink_verify", serde_json::json!({})),
        ],
    );
    assert_eq!(replies.len(), 4, "only protocol messages on stdout: {replies:?}");
    assert_eq!(replies[0]["result"]["serverInfo"]["name"], "shrink-anything");
    let text = |i: usize| -> serde_json::Value {
        serde_json::from_str(replies[i]["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
    };
    assert!(text(1)["candidates"].as_array().unwrap().len() >= 2);
    let cut = text(2);
    assert_eq!(cut["changed"], true, "{cut}");
    assert_eq!(cut["put_back"][0]["id"], "code:lib.py:secretly_used");
    assert_eq!(text(3)["ok"], true);
    assert!(!p.read("lib.py").contains("dead_two"));
}
