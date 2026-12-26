# Shrink an npm tarball

Build one package as you would for release. In that package directory, start with the actual files npm would ship.

```sh
shrink-anything pack
shrink-anything pack --review tests,benchmarks --limit 20
shrink-anything pack --review tests,benchmarks --html ../package-review.html
shrink-anything pack --review tests,benchmarks --patch ../package.patch
git apply --check ../package.patch
```

The project stays untouched. The patch changes packaging rules only. Tests and other excluded files stay in the repository. Use separate invocations for HTML and patch output and choose new files outside the package. Inspect the patch before applying it, particularly broad directory rules that could affect future files.

## What ships

The default trial considers recognized CI configuration, editor and lint settings, test-runner configuration, coverage output and build caches. Add any of the following comma-separated values to `--review` to include additional categories in the trial.

| Category | Candidates |
| --- | --- |
| `tests` | JS and TS test sources, specs and helpers |
| `benchmarks` | JS and TS benchmarks |
| `examples` | Example, demo and sample code |
| `docs` | Markdown, MDX, reStructuredText and AsciiDoc guides |

The planner keeps package metadata, readmes, notices, licenses, declarations, source maps, fixtures, mocks, snapshots and ordinary assets. It checks manifest fields such as `exports`, `imports`, `bin`, `typesVersions` and `browser`, including wildcard prefixes. A file explicitly named in `files` stays. References from retained sources and guides can protect more files, including dependencies of a protected helper. Computed module loading and directory scans can prevent a proposal.

These are conservative heuristics. The planner cannot see every dynamic path, downstream deep import or external link. After reviewing the change, run the real release build and check an installed tarball from a separate consumer. A release hook that generates `.npmignore` may require editing the generator.

## Reading the evidence

Use `--json` for the complete baseline inventory, file decisions and their reasons. Each `files` entry has a package-relative path, unpacked bytes, mode, category and action. The proposed archive contains every entry except those marked `exclude`. If `package.json` grows, `afterBytes` records its new size. Group totals are unpacked baseline bytes. Compression is measured once for the whole archive.

| Result | Meaning |
| --- | --- |
| `proposed` | The measured archive shrank both compressed and unpacked. The patch reproduces the selected exclusions. |
| `unchanged` | No eligible exclusions were selected. Review the categories before trying a wider selection. |
| `blocked` | A check failed, for example a missing built entry point or an unexpected inventory change. Read `warnings`. The report claims zero savings and withholds the patch. |

`shrink-anything pack --fail-over 500KiB` checks the **current** tarball against the limit. A pending proposal earns no credit in CI. Exceeding the limit returns exit code 2. A blocked proposal otherwise returns 1.

The JavaScript API returns the same report. It also accepts an abort signal and a per-invocation npm timeout in milliseconds.

```js
import { optimizePack, renderPack } from '@el4cteo/shrink-anything'

const report = await optimizePack('./packages/client', { review: ['tests', 'benchmarks'] })
console.log(renderPack(report, 10))
if (report.status === 'proposed') console.log(report.saved.gzipBytes)
```

## How verification works

1. Copy the built package into a private temporary directory. Include generated files and respect npm's own selection rules. Omit Git metadata, the root `node_modules` and local npm credentials. Recognized sensitive paths such as `.env` and `.shrink` get empty placeholders. If npm would ship a placeholder, measurement stops.
2. Run the npm CLI shipped with Node using `pack --ignore-scripts --offline --json`, with isolated configuration and cache. Check the actual tarball length and SHA-512 against npm's output. `before.gzipBytes` is the compressed archive size. `before.bytes` is the sum of its file sizes.
3. If the manifest has a `files` allowlist, append negative patterns without reformatting the rest of the manifest. Otherwise append to `.npmignore` or create one. A new `.npmignore` preserves active root `.gitignore` rules because npm stops using that fallback.
4. Pack again in the same disposable tree. Check every retained path, byte count and mode and reject additions. Only the expected manifest size adjustment is permitted. Remove the temporary tree on success, failure or cancellation.

This command runs no package lifecycle scripts, installs nothing and never publishes. Point it at one built package. Workspace roots, bundled dependencies, symbolic links, repeated hard links and special files are unsupported in the copied tree. Input limits are 100,000 files and directories combined and 512 MiB of file contents. Packaging metadata must be lowercase and at most 2 MiB per file. The default timeout is 120 seconds per npm invocation. Package files, paths and patch context can contain private information. Review reports before sharing.

## Measured on published packages

The [benchmark evidence](https://github.com/EL4CTEO/shrink-anything/blob/v1.5.0/docs/evidence/pack.json) covers the built packages pinned by this repository's lockfile, all four review categories, Node 26.15.1 and its bundled npm 11.21.3 on Windows x64. All three baseline tarballs matched the registry SHA-512 values in the lockfile. Sizes below are bytes.

| Package | Files | Unpacked | Tarball | Tarball saved |
| --- | ---: | ---: | ---: | ---: |
| [zod 4.6.7](https://www.npmjs.com/package/zod/v/4.6.7) | 840 → 633 | 6,148,944 → 4,415,534 | 1,141,941 → 803,798 | 29.61% |
| [qs 6.17.2](https://www.npmjs.com/package/qs/v/6.17.2) | 18 → 13 | 581,365 → 240,582 | 118,230 → 63,807 | 46.03% |
| [fast-uri 3.1.9](https://www.npmjs.com/package/fast-uri/v/3.1.9) | 47 → 11 | 241,202 → 86,898 | 50,086 → 21,033 | 58.01% |

Zod kept its public source exports and dropped 198 tests and nine benchmarks from the package. Fast URI kept both JSON fixtures. These trials measure packaging changes on installed snapshots. Editing an installed dependency would be temporary. The durable change belongs in the publisher's source tree.

To reproduce from a trusted source checkout after `npm ci --ignore-scripts` and `npm run build`, use Git and the same Node and npm versions.

```sh
node scripts/pack-bench.mjs --out ../pack-evidence.json
```

The benchmark checks the three registry hashes, applies each patch to a fresh copy using Git, independently repacks and checks the proposed hashes. It installs the local tarballs and their pinned dependencies offline with scripts disabled. It compares retained files by SHA-256, checks the manifest diff and verifies all exclusions. It then executes targeted ESM and CommonJS consumer checks for Zod's public paths and validation, nested query strings and URI parsing and resolution. A different toolchain can change archive hashes.
