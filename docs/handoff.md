# Hand off a review

Use a saved plan to repeat a selection in Shrink Anything. Use a patch to inspect the proposed source changes in Git. Choose one output per `plan` command and a **new file outside the project**. A new file inside the project could invalidate the scan. Paths are relative to the shell's working directory, even with `--dir`.

## Repeat a selection

From the project directory, review the findings and save the eligible edits. Add `--id` to `plan` to select specific findings.

```sh
shrink-anything plan --only code,dep --exclude "examples/**" --save-plan ../review.json
shrink-anything plan --only code,dep --exclude "examples/**" --from-plan ../review.json
shrink-anything verify --only code,dep --exclude "examples/**" --from-plan ../review.json -- npm test
```

Keep the same scan flags, extra `--entry` paths, `--only` values and `--exclude` patterns. Share these separately with the reviewer. Leave off `--id` when loading a plan. The reviewer can use another checkout with identical scanned paths, contents, protection flags and discovery warnings. A changed test, new consumer, different line ending, missing ID or changed edit requires a new review.

The JSON contains only the tool version, full project fingerprint, ordered IDs, a hash of the scope and a digest binding the selection to its concrete edits. It holds up to 10,000 unique IDs and 256 KiB. Readers reject duplicate keys, extra fields, empty selections and linked files. Write a new file to replace an old review.

**The digest detects changes but does not authenticate the reviewer.** Inspect the selection and trust the checkout and command before running checks. Each `verify` or `cut` scans again and runs the check you supply. A saved plan grants no permission to edit files. Use `cut --from-plan` only when ready to apply the passing subset with a local undo journal. Read [Safety and recovery](safety.md) first.

## Export a Git patch

```sh
shrink-anything plan --patch ../proposed.patch
shrink-anything verify --from-plan ../review.json --only code,dep --exclude "examples/**" --patch ../passing.patch -- npm test
git apply --stat ../passing.patch
git apply --check ../passing.patch
```

`plan --patch` exports the untested selection. `verify --patch` exports only the edits accepted together by the check. A partial success can produce a patch and exit 1. Review rejected and skipped IDs before proceeding. No patch is written for an empty selection or failed baseline. Both Git commands above leave the working tree unchanged.

**Treat a patch like source code.** It contains paths, context, replacement text and the full contents of deleted files. Inspect it before sharing. Export uses the scanned working-tree bytes, including UTF-8 BOMs, CRLF and missing final newlines. Git attributes, clean filters or automatic line-ending conversion may change what a different checkout expects. Check the patch against a matching copy.

Text exports use regular UTF-8 files, normally up to 2 MiB with an 8 MiB limit for the root npm lock in dependency mode. Losslessly recompressed PNGs use reversible Git binary patches. Other binary edits, unreadable files, ambiguous empty-file deletions and unsupported permissions stop the entire export. Combined source bytes and patch output each have a 32 MiB limit. If generating exact hunks times out, select fewer edits. Export never applies a patch or creates an undo journal.

On POSIX, the supported permission modes are `0644` and `0755`. Export reads the working tree, so it cannot infer a Git index executable bit on Windows. Windows deletion headers use `100644`. Export from a POSIX checkout if reversing a deletion must restore an executable bit.

## Reproduce the Redux Toolkit handoff

The [recorded run](evidence/handoff.json) replayed 12 IDs in a separate checkout. The 524-byte plan produced a 4,473-byte patch covering seven files. Git applied and reversed it in a temporary copy. All 1,031 original files matched afterward, including the ten outside the scan. This checks patch fidelity. No Redux code or upstream tests ran.

Use a built Shrink source checkout, Git on PATH and a clean LF checkout of [Redux Toolkit at 69820b1e](https://github.com/reduxjs/redux-toolkit/tree/69820b1eeba213891b8b32c113358c8b748801c6). The script checks the revision and full tree hash, prints JSON and removes its temporary files.

```sh
node scripts/handoff-field.mjs ../field/redux-toolkit
```
