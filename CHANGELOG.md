# Changelog

## Unreleased

- Added: `--exclude <glob>` on `scan` and `cut` (and `go`), repeatable, `.gitignore` syntax. Matching files are never reported or edited, still count as users of the code they call, and the list is saved in `.shrink/state.json`. The MCP `shrink_scan` and `shrink_cut` tools take an `exclude` array.
- Changed: dead code whose name appears as a whole word in a `.md`, `.markdown`, `.rst`, `.txt` or `.adoc` file is now risky instead of safe, with that file named in the reason. Docs still don't count as uses.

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
