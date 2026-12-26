# Changelog

## 1.5.0

### Measure what ships

- Run [`bundle dist -- <check>`](docs/bundle.md) to try narrower Zod 4 and Lucide React imports. Two matching build comparisons, the configured checks and raw and gzip limits must all pass before a patch or write.
- Add `--measure dist` to `verify` or `cut` to test ordinary reductions against a fresh build. Set minimum raw and gzip savings independently.
- Inspect [actual npm tarballs](docs/pack.md) with `pack`. Review a proposed exclusion, enforce a download budget or export an offline HTML report. Package scripts stay disabled.

### Review a complete project

- `scan --full` combines four optional passes. `--graph` follows JS/TS roots and import chains, `--deps` plans synchronized npm manifest and lock updates, `--assets` recompresses eligible PNGs and compacts JSON data, and `--deep` adds language checks and similar function reviews.
- Use `graph path/to/module.ts` to see why a file stays. Add `--entry` for launchers the scanner cannot infer. Export the graph with `--html`.
- Inspect installed bytes with `deps`. Try additional JS/TS, Python and Go simplifications with `--deep --only simplify`. Inline Rust test modules stay out of automatic edits and duplicate comparisons.
- The console adds **f** for full scans, **g** for JS/TS module evidence and **p** for package inspection. Existing MCP tools gain graph, dependencies, optional offline package inspection and operator-selected build limits.

### Performance and protection

- Share a TypeScript compiler session for linked and local analysis and avoid unnecessary syntax tree transfers. [Timing methodology and tradeoffs](docs/semantics-15.md).
- Keep protected directories protected across nested ignore rules. Invalidate saved selections and receipts when discovery becomes incomplete. Protect signed and integrity-referenced media even in a duplicate-only scan.
- Export reversible binary PNG patches and read historical media from Git objects. Keep the existing `.shrink/v1` history. Regenerate saved plans and CI baselines when changing analysis scope.

[Real projects and limitations](docs/benchmarks.md) · [CLI reference](docs/cli.md) · [Safety](docs/safety.md)

## 1.0.0

- Review unused code, dependencies and assets in the keyboard console or from a script. Select changes by ID and save the plan for later.
- Use `--deep` for checks across 25 languages. JavaScript and TypeScript use compiler symbols. Other rules use syntax trees and project references.
- Test changes in working copies and undo a delivered session from a local journal. Export a patch for review without editing the original files.
- Compare findings with a Git revision, track build size and generate HTML, SARIF, Markdown, SVG or JSON reports.
- Use the `shrink_inspect` and `shrink_change` MCP tools with the supplied agent skill.

This release requires Node.js 26 or newer. The CLI, agent integration and history format changed. See the [migration guide](docs/migration.md) before upgrading. Keep 0.x available to restore a 0.x journal. V1 is licensed under Apache-2.0.

## 0.5.5

A big one: scans are two to three times faster, far fewer live things are reported as dead, and a cut that fails or is killed can no longer leave edits behind.

- Added: `--exclude <glob>` on `scan`, `cut` and `go`, repeatable, `.gitignore` syntax (`games\g.py` and `./games/` work too). Matching files are never reported or edited, still count as users of the code they call, and the list is saved in `.shrink/state.json`. The MCP `shrink_scan` and `shrink_cut` tools take an `exclude` array (#7, #8, thanks @nasif-naseef).
- Changed: dead code whose name appears as a whole word in a `.md`, `.markdown`, `.rst`, `.txt` or `.adoc` file is now risky instead of safe, with that file named in the reason. A file a doc names, and the modules of a library, are risky too. Docs still don't count as uses.
- Faster: the project is walked and read on all cores at once, language patterns are compiled only for the languages the project has and a line is matched against all of them in one pass, names are counted with a faster hash and merged in parallel, and the duplicate and dead-code finders run in parallel. A scan of Django goes from 1.6 s to 0.5 s, Rails 1.3 s to 0.5 s, Laravel 1.0 s to 0.45 s; small projects from 85 ms to 40 ms. Same results as before on all of them.
- Fixed (reported as safe to cut while still used): Ruby classes reached by their constant (`PaymentProcessor` in `payment_processor.rb`), Blade views, React Native `.ios`/`.android`/`.web` files, `.bench`, `.e2e`, `.cy` and `.test-d` files, Rails, Laravel, Next, Nuxt and SvelteKit convention files, Next/SvelteKit/Remix exports (`metadata`, `GET`, `handle`, `load`...), files in a folder under a recursive loader, names built at run time (`name + "_exporter"`, `import(`./locales/${lang}.js`)`), `src/env/` and other folders that only look like build output (and a virtualenv anywhere, or `obj` beside a `.csproj`), non-UTF-8 files and scripts without an extension (`bin/cli`, `.husky/*`) that name something, `.phtml`, `.inc`, `.pyx`, `.gltf` and other files that can mention a name, PHP files with HTML around the code, Lua table fields, Rust trait impls with a `where` clause or a `for` on its own line, C `__attribute__((constructor))`.
- Fixed (data loss): a definition that shares its line with other code (`function dead(){}function live(){}`, `const a = 1, b = 2;`) is left alone instead of taking the other code with it.
- Fixed (dependencies): `react`, peers such as `@emotion/react` of `@mui/material`, database drivers of an ORM, `-sys` and vendored Cargo crates, and commands whose name isn't their package's (`vue-cli-service`, `run-p`) are no longer reported as unused; `go.mod` `replace` lines are not dependencies; `docs/**/constraints.txt` is prose, not requirements; manifests under `examples/` and `fixtures/` are not judged; removing a hashed requirement takes its `--hash` lines too.
- Fixed (assets): `my photo.png` named as `my%20photo.png`, and `-dark`/`-light` variants of a named asset.
- Fixed (safety): every backup is journaled as it is taken. A cut that fails, or is killed, puts its edits back (or the next `undo` does, and `status` says so; that `undo` is the whole undo, the last finished run stays); a new run never writes over old backups; `state.json` is written atomically; two runs can't edit one project at once; `undo` restores every file it can instead of stopping at the first missing backup; `--exclude go.mod` is honoured by `go mod tidy`; files that aren't UTF-8 are never part of an agent run's snapshot, so they can't come back changed.
- Fixed (MCP): a wrongly typed argument, or an unknown kind in `only`, is an error instead of a silent default, and a non-UTF-8 byte or a JSON array on stdin gets a reply instead of ending the server.
- Fixed: duplicate groups no longer include empty files, files of comments, or copies that only tests have; skipped unittest tests are not counted as tests that ran; a Python file with a BOM no longer fails the syntax check.
- Release: the tag, `Cargo.toml`, `Cargo.lock`, the npm packages and the plugin manifests must agree before anything builds; every build is `--locked` and smoke-tested; the crate ships only what it needs (35 files instead of 84); npm packages are staged with `npm stage publish` and wait for your approval (`npm stage list`, `npm stage approve <id>`); a failed publish can be re-run. The launcher says so on musl (Alpine) and exits like a shell when its child is killed by a signal.
- Requires Rust 1.89 to build from source.

## 0.1.3

- Fixed: function, method and type names that start with a non-ASCII letter (Arabic and other scripts) are found in Python, JS/TS and Go, consistent with the lexer (#6, thanks @mlubbad).
- Fixed: Go methods in caseless scripts are treated as unexported unless they start with an uppercase letter (#6).
- Fixed: the SVG report's check command no longer reorders right-to-left text (#6).

## 0.1.2

- Fixed (Windows): `npm` now resolves to `npm.cmd`, and `cmd /c` is no longer mangled by Git Bash into `cmd C:/`, which made the check a no-op ([#4](https://github.com/EL4CTEO/shrink-anything/issues/4), thanks @Cipher208).
- Fixed: a `'''` char literal no longer leaves a stray quote in the lexed code (#2, thanks @bluzername).
- Fixed: a regex after `yield`, `else`, `do`, `instanceof`, `new`, `await`, `throw` is read as a regex (#3, thanks @bluzername).
- Codex: installable via marketplace; skill docs list every command and MCP tool (#5, thanks @GamerDubz).

## 0.1.1

- Fixed: names with non-ASCII letters (`résumé_title`, `dаta_format`) were reported dead and cut while still called. Mentions are now split exactly where definitions are (Unicode `\w`) ([#1](https://github.com/EL4CTEO/shrink-anything/issues/1)).
- Dynamic name prefixes and folder paths with non-ASCII letters now keep what they reach.

## 0.1.0

- Finds dead code in 19 languages, dead files, unused dependencies (npm, pnpm, yarn, bun, Cargo, pip, Go modules) and duplicated code.
- `cut` deletes what's dead and runs your check after every batch: what passes stays, what breaks is put back.
- `go --agent` hands duplicates and risky candidates to a coding agent and keeps its work only if the check agrees.
- `undo`, `report` (markdown + SVG card), `--size` to weigh a build output, MCP server, Claude Code plugin and skill.
