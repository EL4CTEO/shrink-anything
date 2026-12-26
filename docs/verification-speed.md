# Verification workspaces in 1.5

## Measured change

Median verification time fell **18.5% in the first comparison and 32.6% in the repeat** on a Windows x64 machine with an Intel Core i5-10500 and Node 26.15.1. The check itself took less than one second across two launches in every sample. These numbers describe a workload dominated by copying and deleting the installed dependencies.

| Comparison | Files per workspace | Median 1.0.0 | Median 1.5.0 | Faster pairs | Median parent CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| First | 11,626 | 38.77 s | 31.60 s | 3/4 | 49.45 → 48.67 s |
| Repeat | 11,664 | 38.41 s | 25.87 s | 3/4 | 51.03 → 48.75 s |

Each comparison used a fixed fixture of about 386 MB. The npm lockfile stayed the same. Vitest's local cache grew between fixture setups, so the two comparisons have separate file counts and digests. Both copies matched their fixture before each comparison. All 32 timed working directories were unique and removed on return.

Machine load varied, particularly during another build in the first comparison. The new copier was slower in two pairs, by 34% and 17%. Median parent CPU time fell by only 1.6% and 4.5%. The main improvement comes from doing more of the waiting concurrently. The size of that benefit on other filesystems or with longer test commands remains unmeasured.

## What changed

Verification creates a private directory for the baseline and another for every trial. A command may rewrite a package under `node_modules`, so even installed packages need independent writable files. Shrink still requests a copy-on-write clone where the filesystem supports it and otherwise copies the file. It never uses hard links back to the checkout.

The previous copier processed one directory at a time. A package containing three files could keep only three operations in flight, even when thousands of other packages were waiting. The new copier shares 32 slots across directories. A completed directory read adds its children to the queue. A completed file copy frees a slot immediately.

On an error, the queue stops taking work and waits for every outstanding operation before removing the temporary directory. Cancellation is checked between jobs and after the last write. Each private copy omits recognized secret files, version-control metadata, selected caches and any requested build output. Internal links are redirected inside the private tree. External links fail verification. Input guards continue checking the scanned files and additional source and test inputs. A trusted command still has the user's operating system permissions.

## Reproduce the comparison

Use Node 26 and two trusted source checkouts of Shrink Anything. Build `v1.0.0` at `25ae42c8364387e67fc0bd0aa6f6dd32fac75d0b` in a sibling directory called `shrink-v1`. Run `npm ci` and `npm run build` in each checkout. From the 1.5 checkout, run the offline benchmark.

```sh
node scripts/verification-bench.mjs ../shrink-v1/dist dist 4 > ../verification.json
```

The script makes two physical copies of the installed npm tree in a disposable project, one at the root and one under `packages/legacy`. It also creates a candidate text file and a small Node check that imports only built-in modules. Allow space for both installations and one temporary verification workspace. There is no package installation or third-party build inside the fixture.

Each variant first makes an untimed copy. The script compares a digest of every path, mode, file content and link target with the source. It then runs four pairs in alternating order in one Node process. Filesystem caches stay in place. Both variants use the 1.0.0 verifier, changing only its import of `verify/workspace.js`. This holds discovery, edit planning, test execution and result parsing constant.

Each timed call to `verify()` runs a baseline and one deletion trial, including both fresh copies, input checks, subprocesses and teardowns. The command checks the original content of a package manifest in each installation, then overwrites both manifests in its own copy. The harness requires the candidate to be present only in the baseline, the deletion to be accepted and each working directory to be unique and removed on return. A final untimed digest checks that the original fixture remained intact.

Each invocation produces one comparison. The [individual samples](evidence/verification.json) contain both outputs under `mixed` and `repeat`. They record elapsed milliseconds, the baseline and trial split, time inside the two command launches, and parent CPU milliseconds excluding subprocesses. CPU time sums work across threads and can exceed elapsed time. Fixture setup, discovery, module loading and the extra digest comparisons are outside the timer.
