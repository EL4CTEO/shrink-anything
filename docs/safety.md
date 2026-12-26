# Safety and recovery

**Start with a backup or a clean version-control checkpoint.** Shrink Anything edits the working tree, including eligible uncommitted and untracked files. It never creates a Git commit. Undo depends on the local journal.

## Review the selection

Plain `scan`, `explain` and `plan` read the project without running its code. `safe` means eligible for testing. `review` findings have no automatic edit. Check warnings and diffs for [analysis limits](languages.md), especially dynamic imports, plugins and external callers.

- Recognized tests, generated files and matches for `.shrinkignore` or `--exclude` stay protected while supplying reference evidence.
- `.gitignore` matches, nested repositories, symbolic links, dependency and build directories, and common secret filenames can be absent from the scan. Binary files, invalid UTF-8 and files over 2 MiB are normally hashed without text analysis. Dependency mode permits larger root npm lockfiles.
- `scan --cache` stores findings locally and still hashes inputs. Verification uses fresh analysis. Review diffs, logs and reports for sensitive details before sharing.

Keep the same directory and scope flags throughout. Replace `HASH` with the plan’s `fingerprint`, which covers scanned paths, contents and protection flags. **Pass `--id` to keep your selection.** Replace `ID` with one or more comma-separated finding IDs. Omitting it can include other eligible edits.

```sh
shrink-anything plan --json
shrink-anything verify --id ID --expect HASH -- npm test
shrink-anything cut --json --id ID --expect HASH -- npm test
```

`verify` tests edits in disposable copies. `cut` (alias `go`) verifies again and applies the passing subset without another prompt. **Exit 1 can mean partial success.** Check `applied`, `session`, `accepted`, `rejected` and `skipped` before retrying. Each successful application creates a separate session. Rescan before another cut.

## Choose a meaningful check

### Optional analysis and measured builds

- `--full` includes `--deep --graph --assets --deps`. Additional `--entry` paths matter for workers, scheduled jobs and nonstandard launchers. Missing roots and runtime loading can hide consumers. A protected directory stays protected even if nested rules try to re-include a file.
- Root npm lockfiles up to 8 MiB can be parsed in `--deps` mode. Review manifest and lock changes together. Removed packages are pruned from the check copy. Your original `node_modules` stays untouched. Validate with a clean install in a separate checkout when your environment permits.
- PNG optimization can change byte hashes. JSON compaction can change whitespace. Retain the originals for signed payloads, byte-sensitive caches or consumers that depend on formatting. Add `--exclude` when in doubt. The [asset checks](assets-optimizer.md) detect several integrity conventions but cannot discover every external consumer.
- `--measure` omits the selected build output from copies so the command must regenerate it. `bundle` may grow sources and requires two matching original/edited comparisons. Review the [build evidence](bundle.md) and test application behavior, including custom resolution and deployment steps.
- `pack` invokes local npm with lifecycle scripts and network requests disabled. Inspect every proposed exclusion. A verified tarball inventory cannot prove that a downstream consumer never reads one of those paths.

### Check execution

**Checks run with your permissions.** Trust the project, dependencies and command before running them. The check can access environment credentials, the network and files outside its temporary directory. Embedded absolute paths, editable installs and shared caches can still point at your checkout. Undo covers only Shrink Anything edits.

- Put one noninteractive command after `--`. Use a project script for multiple steps. On Windows, `.cmd` and `.bat` shims reject arguments containing embedded double quotes, percent signs or newlines. Use the executable directly if needed.
- Each baseline and trial gets a fresh copy of the live checkout. Copies can include Git-ignored files, `node_modules`, virtual environments and existing build output. They omit Git metadata, `.shrink`, selected caches and common secret filenames such as `.env`. Rebuild before testing if tests import `dist`. A stale build can pass with broken source.
- A failed baseline stops verification. Trials must exit successfully and leave guarded source and test files as expected. A recognized positive failure count or zero passing tests fails the check even if a wrapper exits successfully. A recognized pass count cannot fall or disappear. If the runner’s output is unrecognized, only exit status and file checks are available.
- Git-ignored source and test inputs covered by the copy guard must also match across verification copies and at delivery. Generated outputs, the complete installed dependency tree, process environment and external services are outside that guard. Keep them stable throughout the check.
- Failed batches can split into smaller trials. The default budget allows 20 trials after the baseline. `--max-runs` limits trials and `--timeout` sets seconds per command, default 120. Copying, hashing and cleanup take additional time. Allow temporary disk space for dependencies and build outputs, plus memory and backup space for changed files.

MCP can run the configured check even without `--allow-write`. That flag enables application and named undo. Review accepted IDs and inspect truncated diffs locally. The latest receipt works once, within five minutes, in the same server process.

## Protect the journal

Pause auto-save, build watchers and dependency installs. The writer lock coordinates Shrink Anything sessions. Other processes can still change files between checks or see a partially applied batch.

`.shrink/v1/` contains unencrypted original bytes, session manifests and optionally `report.sqlite`. Keep it intact and exclude it from archives, deployments and shared sync folders. Git ignore rules alone cannot do this. Checksums detect corruption but do not authenticate the journal. Only use undo and recovery with a journal you trust.

Undo restores file bytes and ordinary permission bits. Ownership, timestamps, custom ACLs, extended attributes and NTFS alternate streams can change or disappear. Windows read-only files, hard-linked targets and symbolic-link edit paths are refused. Recovery handles interrupted processes. Power-loss durability depends on the filesystem, particularly on Windows where directory sync is unavailable.

## Restore or troubleshoot

```sh
shrink-anything status --json
shrink-anything undo --session SESSION_ID
```

Replace `SESSION_ID` with the newest ID after reviewing its paths. Plain `undo` always targets the latest session. To reverse several cuts, inspect status again after each undo.

- **Interrupted or pending session.** After the writer stops, run `shrink-anything recover`, then check status. Recovery rolls back interrupted cuts and finishes interrupted undos. It can reclaim a dead local writer’s lock. Verify the owner of any unfamiliar lock.
- **Conflict or damaged backup.** Save your files and journal separately before investigating. Undo refuses changed contents, changed modes and recreated deletions. Compare against your backup. Resolve conflicts before retrying the named operation.
- **Already applied or restored.** A cleanup or sync failure can follow a completed edit. Check status and the working tree first. Repeating plain undo could reverse the preceding session.
- **Copy or link failure.** Use a temporary directory outside the project. Broken links and links pointing outside the root can stop verification even in ignored directories. Choose the containing workspace or use an external Python environment. Windows may require permission to recreate internal links or junctions.
