# Watch a project while editing

Run `watch` from the project directory or select a folder with `-C`. It shows a fresh scan immediately and updates after saves. Press **Ctrl+C** to stop.

```sh
shrink-anything watch
shrink-anything -C path/to/project watch --only code,dep --debounce 800 --limit 10
shrink-anything watch --exclude 'examples/**' --json
```

The watcher listens before the first scan starts. It waits for **500 ms** without a relevant file notification before rescanning the entire project. Set `--debounce` from 50 to 60,000 milliseconds. Multiple saves share one pending scan. If you save during a scan, the next scan starts after the current one finishes and the quiet period has elapsed. Continuous writes can postpone a refresh.

Each scan reads the current files, so edits to a consumer can change a finding in a different file. For example, referencing a previously unused image in a protected test can resolve the asset finding. The normal `--only`, `--exclude`, `.gitignore` and `.shrinkignore` rules apply. New ignore rules can change coverage and the number of findings. Check warnings before interpreting a drop as a fix.

## Reading the updates

`--limit` controls how many findings appear in the terminal, with 15 shown by default. Later reports include counts relative to the preceding report. When the scanned project fingerprint and warnings are identical, the watcher suppresses the repeat. A changed input can yield a fresh report even if the counts stay the same.

`--json` emits **JSON Lines**, one complete scan report per line with four additional fields.

| Field       | Meaning                                                                                   |
| ----------- | ----------------------------------------------------------------------------------------- |
| `initial`   | True for the first report only.                                                           |
| `added`     | Findings unmatched in the previous report. All findings count as added on the first scan. |
| `resolved`  | Previous findings that no longer match.                                                   |
| `unchanged` | Matching occurrences, each counted once.                                                  |

Matches use the scanner’s baseline keys. An unchanged declaration moving down a few lines can still match even when its ID changes. A rewritten declaration, changed risk or renamed file can count as one resolved finding and one new finding. Use the latest IDs when running `explain` in another terminal. For a comparison with a commit, see [since](revision.md).

**Redirect output outside the project.** A log inside the tree can become a scan input and cause repeated updates. The watcher tries to recognize direct writes to a regular stdout file. Shell pipelines, missing filenames in notifications and other logging tools can defeat that check.

```sh
shrink-anything watch --json > ../shrink-events.jsonl
```

## Operating limits

- Choose a trusted local project folder. Watch runs no project commands, writes no cache or project files, and opens no network service. Reports can include paths, symbol names and diagnostic evidence. Keep logs private.
- Recursive notifications come from the operating system. The watcher discards common noise under Git metadata, dependencies and build directories. The OS may still allocate resources for those directories or report changes without filenames. A missing filename triggers a fresh scan.
- Some network shares, mounted volumes and virtual filesystems can delay or lose notifications. Restart after moving or replacing the root. If the watcher reaches a system limit, fails to scan or encounters an error, fix the cause and restart it. Use a fresh `scan` before making decisions.
- Ctrl+C cancels queued work. An active analyzer can take time to reach a cancellation point. Use `plan` and a trusted verification command separately to review any edits.
