# Compare the working tree with a commit

Use `since` to see which findings appeared, changed or disappeared since a local commit. The default revision is `HEAD`.

```sh
shrink-anything since
shrink-anything -C path/to/repository since HEAD~1 --limit 20
shrink-anything since origin/main --only code,dep --exclude 'examples/**' --json
shrink-anything since v1.0 --fail-on safe
```

Choose the **repository root**. Use a branch, a tag, a commit ID or an existing remote-tracking ref. Quote `HEAD^` on shells that interpret the caret. Plain names use ASCII letters, digits, underscores, dots, slashes and hyphens, beginning with a letter, digit or underscore. Ancestor suffixes such as `~2` and `^1` work. Ranges, path expressions and reflog searches are unsupported. The chosen ref resolves once to one commit. A branch comparison uses its tip directly, without computing a merge base.

## What changed

Each side gets a fresh whole-project analysis. Suppose a protected test supplied the only reference to `assets/apple.svg`. Deleting the reference can make that unchanged asset appear under **new**. An untracked page that references it can resolve the finding again.

The earlier scan reads the commit’s tracked files. The current scan reads files on disk, including untracked files within scope. The index is never scanned as a separate version. For staged changes followed by further edits, the current file wins.

Each tree uses its own nested `.gitignore` and `.shrinkignore` files. A warning flags differing rules, even if an ignore list ignores itself. The same `--only` and `--exclude` options apply to both sides. Excluded and protected files still supply evidence. Warnings about missing consumers deserve attention on either side.

| Result    | How to read it                                                                                                              |
| --------- | --------------------------------------------------------------------------------------------------------------------------- |
| New       | A current finding with no match in the commit.                                                                              |
| Changed   | A matching target has different evidence in its source, a different risk or a detected file move. Review the current ID.    |
| Resolved  | A previous finding has no current match. Check for scope changes, deleted files and incomplete scans before counting a fix. |
| Unchanged | The finding matched once, even if its line number or scan ID shifted.                                                       |

Matching first uses the scanner’s baseline keys, including the rule, risk, target, related locations and exact edit material. Readable text uses LF for comparison. Actual byte counts, scan IDs and project fingerprints retain each side’s original bytes. For some review-only findings the key covers the source through the end of the file, so an unrelated later edit can count as a change.

Remaining findings pair only when both sides have one candidate for the same kind, rule, path and symbol name. A disappearing path can pair with a new one if their normalized file content matches uniquely across both projects. A rename counts as changed. Ambiguous matches, edited renames and rule changes can appear as separate new and resolved findings.

### Why counts can differ on a clean checkout

Git may convert line endings on checkout. That can change the total bytes and fingerprint even when every finding matches. Mixed line endings can also affect byte-identical duplicate detection. On Windows, Git can represent tracked symlinks as ordinary files containing a target path. The historical scan skips the symlinks while the working scan sees those regular files. This can affect file counts, warnings and reference evidence. Neither scan follows a symbolic link.

## Reports and CI

`--limit` controls the total number of displayed rows. New findings come first, followed by changed and resolved findings. The summary compares both complete scans, including the estimated savings from independent eligible edits.

`--json` returns the full result. `ref` and `commit` identify the earlier revision. Each of `before` and `after` contains a scan summary, fingerprint, finding count and warnings. `added` and `resolved` contain findings. `changed` contains pairs with `before` and `after` findings. `unchanged` is a count. `byKind` gives the four counts for every represented kind. Top-level `warnings` describe comparison issues. Use current IDs from `added` or `changed[].after` with `explain`, keeping the same scan options.

`--fail-on safe` exits 2 when a new or changed current finding is eligible for testing. `--fail-on any` also counts review findings. This includes detected renames. Resolved and unchanged items alone do not trigger either threshold. Errors exit 1. Review warnings separately.

## Local access and limits

- Use a trusted Git installation on `PATH` supporting `--no-lazy-fetch` and a regular checkout with a real `.git` directory. Linked worktrees and submodule roots using a `.git` pointer file are unsupported. A complete local commit is required. Sparse checkouts can make files look removed.
- Git reads commit metadata, lists the tree and supplies raw blobs in memory. The command performs no checkout, archive extraction, fetch, index update, cache write or project command. Checkout filters and Git LFS downloads do not run. Stored pointers and local expanded files may differ.
- Normal discovery exclusions apply, including common secret filenames. Links and nested repositories supply no contents. Historical names must be portable UTF-8 paths, without path traversal, Windows device names, short-name aliases or case and Unicode normalization collisions.
- The revision reader accepts up to 100,000 tree entries, a 16 MiB tree listing, 64 MiB per blob and 256 MiB of blob reads in total, including ignore-list reads. Git processes have a 60-second timeout each. As in `scan`, text analysis requires valid UTF-8 up to 2 MiB. Keep the working tree stable during comparison.

For CI without local Git history, see the [saved baseline workflow](../README.md#reports-automation-and-limits).
