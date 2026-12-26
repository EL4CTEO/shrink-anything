# Command line guide

[Back to Shrink Anything](../README.md) · [Language coverage](languages.md)

Use `scan` for a quick review or `scan --full` for every static pass. Keep the same scope when inspecting an ID or verifying a saved plan.

## First run

`shrink-anything --help` shows the everyday commands. Use `--help-all` for the full list or `shrink-anything scan --help` for one workflow.

Use Node.js 26 or newer. From a source checkout, install the pinned dependencies and build once.

~~~sh
npm ci
npm run build
node dist/cli.js doctor
node dist/cli.js demo
~~~

The demo creates a small shopping cart project, verifies three changes against its tests, applies them there and checks the restored bytes. Your working tree stays untouched.

To use the short command from other projects, install the local build on your own machine with `npm install --global .`. Alternatively, call the built `dist/cli.js` with Node. The Windows bundle also includes `shrink-anything.cmd`. This guide describes **1.5.0**. The previously published Rust series has a different interface.

~~~sh
shrink-anything -C path/to/project
~~~

![The terminal home screen with project, history, demo and help](assets/console.png)

**Keyboard** · Press `o` on the home screen to switch folders when no check was pinned on startup. Move with ↑ ↓, change categories with ← →, search with `/` and open evidence with Enter. Mark an eligible edit with Space or toggle the current group with `a`. Press `d` for a diff, `w` for warnings, `v` to verify, `?` for help and Esc to go back. The console asks separately before running a check and before writing.

Press `i` for an overview by file and rule, `s` to change the sort order and `m` to show only marked items. After an edit, `r` starts a fresh scan. Only still-valid choices survive. A failed refresh blocks verification until you rescan successfully.

![The Orchard overview with independent edits, protected files and findings grouped by path and rule](assets/overview.png)

The screen adapts to narrow terminals. Set `SHRINK_THEME=light` or `SHRINK_THEME=dark` to override the palette. `NO_COLOR` disables color. A bare command prints help when a terminal is unavailable.

### Shell completion

Run `shrink-anything completion powershell` to print a completion script. Review it, save it to a new file and dot-source the file with `. ./shrink-completion.ps1`. For `bash`, `zsh` or `fish`, substitute your shell name and use `source` on the saved file. Zsh requires `compinit` first. The command never changes shell profiles.

## Choose how much to inspect

At the home screen, press **f** to switch between standard and full scans or **p** to inspect an npm package after confirmation. Press **g** on a JS/TS finding to inspect its module connections. You can also use one pass at a time.

| Option | Scope |
| --- | --- |
| `--deep` | Additional private code checks, concise expressions and near-duplicate review across [supported languages](languages.md) |
| `--graph` | [Trace JS/TS roots and exports](graph.md). Repeat `--entry path/to/start.ts` to include extra launchers. |
| `--deps` | [Private npm applications and workspaces](deps.md) with root package-lock v2 or v3 |
| `--assets` | [Lossless PNG optimization and JSON whitespace removal](assets-optimizer.md) |
| `--full` | All four passes above. No build, install or package command is executed. |

Use `--only code,file,dep,asset,duplicate,simplify` to filter kinds. Repeat `--exclude` to protect additional inputs. Keep your flags and entries when using another command on the same IDs. Dependencies require checking consumers beyond the selected files. Coverage warnings can make proposals review-only.

~~~sh
shrink-anything graph --html ../modules.html
shrink-anything deps --json
shrink-anything pack --review tests,benchmarks --html ../package.html
shrink-anything pack --fail-over 500KiB
shrink-anything bundle dist --min-gzip-saved 2KiB -- npm run test-and-build
shrink-anything verify --full --measure dist --min-saved 1KiB -- npm run test-and-build
~~~

`pack` uses offline npm with scripts disabled in copies. The ceiling applies to the **current** download. [`bundle`](bundle.md) runs your trusted build and compares real outputs twice before offering a result. Use `--patch ../build.patch` to save a proposal, or `--write` to apply verified imports with undo. Choose a new output file for every export.

## A review from the command line

~~~sh
shrink-anything languages
shrink-anything scan
shrink-anything scan --deep
shrink-anything scan --only code,dep --exclude 'examples/**'
shrink-anything plan
shrink-anything verify -- npm test
~~~

A scan reads the project without executing project scripts. **Ready to test** (`safe` in JSON) means the scanner can construct an edit. **Review** means a human must decide how to proceed. No review finding enters a cut.

`plan` shows the patch and the project fingerprint. Start with one change on unfamiliar code. Replace the placeholders below with the ID and fingerprint you reviewed. Keep the project directory, scan flags, `--entry` paths, `--only` filters and `--exclude` patterns the same throughout.

~~~sh
shrink-anything explain <id>
shrink-anything plan --id <id>
shrink-anything verify --id <id> --expect <fingerprint> -- npm test
shrink-anything cut --id <id> --expect <fingerprint> -- npm test
shrink-anything status
shrink-anything undo --session <session-id>
~~~

**`cut` writes immediately after verification.** The `go` alias behaves identically. Without `--id` or `--from-plan`, these commands try all independent eligible edits. `--expect` binds the indexed inputs. Supply `--id` too to bind the selection. `verify` leaves the original files alone. `cut` performs a fresh verification even if you just ran `verify`.

For review across sessions, use a [saved plan or Git patch](handoff.md). Create new files outside the project. Preserve the same filters and order when you reload a selection.

~~~sh
shrink-anything plan --save-plan ../selection.json
shrink-anything plan --from-plan ../selection.json
shrink-anything verify --from-plan ../selection.json --patch ../passing.patch -- npm test
git apply --check ../passing.patch
~~~

A plan carries IDs and checksums. It contains no executable instructions and grants no permission to edit. A patch includes source context. Treat it as private. `plan --patch` exports untested edits. `verify --patch` exports only those that passed together.

A failing baseline stops the run. A failing batch is split within the trial budget, with earlier successes included in later trials. Only a combination that passed together can be delivered. A partial cut can **write a passing subset and exit 1**. Check the result and `status` before retrying.

> Run checks only on trusted projects. A copy isolates ordinary relative file writes. Checks still inherit your OS access, environment and network. Use a command that rebuilds from source and exercises the affected behavior. [Read the operational limits](safety.md).

## Scope and evidence

| Question | Command or guide |
| --- | --- |
| What changed since a commit? | `since HEAD` · [Git comparison](revision.md) |
| Can I see changes while I work? | `watch --only code,dep` · [Live scans](watch.md) |
| Which individual JS/TS exports lack a visible consumer? | `surface` · [Export review](surface.md) |
| Which private declarations can disappear together? | `scan --only code` · [How symbol analysis works](analysis.md) |
| Which source modules may be unused? | `scan --graph --only file` · [JS/TS groups](graph.md) |
| Which packages or assets have no observed consumer? | `scan --only dep,asset,duplicate` · [Inventory rules](inventory.md) |
| Which functions look alike or could be simpler? | `scan --deep --only duplicate,simplify` · [Scope](languages.md) |
| Did the distribution actually shrink? | `weigh dist --against previous-dist --gzip` |
| Will this build fit our limits? | `weigh dist --budget budget.json --html ../weight.html` · [Build budgets](budgets.md) |
| How can I share this with a reviewer? | `report --format html --out ../review.html` · [Offline shortlist](review.md) |
| What should an agent see? | `task` · [Two MCP tools and one skill](agents.md) |

Put recurring protection patterns in `.shrinkignore`. It uses gitignore-style patterns. Protected files can keep references live. The scan omits Git-ignored files, dependencies, common build folders, links and secret-like filenames. Review warnings for gaps. Coverage varies by [language](languages.md). No static scanner can guarantee that dynamic or external consumers are absent.

## Reports, automation and limits

~~~sh
shrink-anything scan --json
shrink-anything scan --cache
shrink-anything scan --save-baseline .shrink-baseline.json
shrink-anything scan --baseline .shrink-baseline.json --fail-on safe
shrink-anything since HEAD --fail-on safe
shrink-anything weigh dist --gzip --save-budget budget.json
shrink-anything weigh dist --budget budget.json
shrink-anything report --format svg --out shrink.svg
shrink-anything report --format sarif --out shrink.sarif
shrink-anything task --out review.md
~~~

- `--cache` stores a local SQLite report in `.shrink/v1` and re-hashes the inputs on each read. Verification and delivery always use fresh scans.
- A CI baseline stores hashes. Commit it with your project and use the same scope on both runs. `--fail-on safe` returns 2 for a new eligible edit and `--fail-on any` also includes review findings. Errors and incomplete checks return 1. Scan and report warnings need separate attention.
- `since` compares the working tree with a local Git commit at a regular repository root. Thresholds include added and changed findings. `surface` inspects JS/TS exports separately. Use `explain <id> --surface` for the evidence. These items stay under manual review.
- `report` supports Markdown by default and `html`, `svg`, `sarif`, `json` and `agent`. File output is exclusive. Choose a new path for each report. Output and baseline paths resolve from your shell's current folder. With `--json --out`, an explicit `--format` chooses the file contents and stdout reports the saved path as JSON.
- `weigh --save-budget` sets ceilings from an existing build. A future violation returns 2. Add `--html <file>` to a budget check for an offline summary. Save both artifacts outside the measured directories.
- `weigh` groups build files by kind. `--gzip` sums independent level-6 gzip streams, including their headers. `--against` subtracts an earlier build. A negative delta means smaller. Byte-identical files can still require distinct URLs. Both paths resolve under `-C`.
- `--timeout 120` applies to each check in seconds. `--max-runs 20` limits trials after the baseline. Use a package script for pipelines. Arguments after `--` go to the check.
- `status` shows local history. `undo` restores the latest change and refuses conflicting edits. `recover` handles interrupted transactions. Keep `.shrink` private and intact.

## Development

~~~sh
npm run check
npm run format:check
npm run bench -- src
node scripts/field-setup.mjs --help
~~~

See [architecture and the TypeScript API](architecture.md), [benchmark evidence](benchmarks.md) and [migration from 0.x](migration.md). The source distribution includes tests, field runners and brand artwork. The npm package carries the compiled command, API declarations, docs and agent skill.

Shrink Anything focuses on removing code and verifying behavior. [Fast Anything](https://github.com/EL4CTEO/fast-anything) profiles runtime performance. The new S mark and wordmark share the slanted lettering and mint palette of EL4CTEO's Fast Anything identity. Generate the artwork with `npm run brand`.

[Apache-2.0](../LICENSE) · EL4CTEO
