# Field benchmarks

## 1.5 results

[Open the interactive comparisons](examples/Release-1.5.html) in a browser after downloading the HTML. The report is self-contained. Run `node scripts/impact.mjs ../results.html` after building to regenerate it from the evidence in this checkout.

An application bundle, the contents of `node_modules`, a compressed package download and a source checkout answer different questions. Do not add these reductions. Each row below measures the same input with and without one change, on Windows x64. The evidence includes package versions, commits, hashes and the checks that ran.

| Target and scope | Before → after in bytes | What passed |
| --- | ---: | --- |
| [Capacitor Stripe demo server](research.md#a-complete-cloudflare-worker) · whole Worker | 1,638,168 → 1,046,827 | Wrangler dry run, type check, lint and 14 tests on all four builds. [JSON](evidence/capacitor.json) |
| [Git Town Action](bundle.md#git-town-action) · production JavaScript | 2,438,724 → 1,854,750 | Build, type check and 18 tests on all four builds. [JSON](evidence/git-town.json) |
| [React Weather App](deps.md) · installed packages | 177,356,281 → 68,717,149 | Clean installs and four byte-identical Vite builds. Deployment savings were zero. [JSON](evidence/deps.json) |
| [Zod 4.6.7](pack.md) · repacked npm download | 1,141,941 → 803,798 | Optional test and benchmark exclusions, registry hash, independent repack and targeted ESM/CommonJS imports. [JSON](evidence/pack.json) |
| [qs 6.17.2](pack.md) · repacked npm download | 118,230 → 63,807 | Same packaging checks and nested-query smoke tests. [JSON](evidence/pack.json) |
| [fast-uri 3.1.9](pack.md) · repacked npm download | 50,086 → 21,033 | Same packaging checks and URI parsing tests. [JSON](evidence/pack.json) |

Both original and edited build hashes repeated for the two full applications. The Worker saved **83,065 gzip bytes** and the GitHub Action saved **80,529 gzip bytes**. Both changes increased source length. These results depend on the imports, bundler and entry points. Check the [reproduction guide](bundle.md) for all six additional entry-level trials.

### Results we did not count

- [Fireworks](evidence/bundle.json) shrank by 167 raw bytes and grew by 19 gzip bytes. The CLI rejected it and emitted no patch.
- [Microsoft AI Engineering Coach](research.md#a-packaged-vs-code-extension) produced a 17.02% smaller VSIX in a research trial. Both full test runs reported 4,259 passes, 7 failures and 5 skips. Six filesystem failures passed on a targeted rerun. A locale-dependent assertion failed on both versions. We record a build observation only.
- [DrawDB](evidence/graph.json) had nine changes totaling 1,380 source bytes. The isolated local esbuild outputs were identical. External packages were excluded and the full Vite app and browser tests were not run.
- Three [framework regressions](research.md#framework-entry-points) in a development build would have removed required files in Next.js, Remix and SvelteKit. The release keeps these files. Avoided deletions earn no savings.

### Source and asset checks

| Real project | Proposed reduction | Validation |
| --- | ---: | --- |
| [Nano ID](evidence/nano-id.json) | 19 source bytes | Original and trial each passed 91 Node tests. |
| [Express](evidence/express.json) | 37 source bytes | All 1,290 Mocha tests passed on both versions with the same 15-second per-test timeout. A previous 2-second trial timed out and produced no patch. |
| [more-itertools](python-reductions.md) | 212 source bytes | Both runs had 927 passes and 18 skips. Undo restored the original bytes. [JSON](evidence/python-unseeded.json) |
| [go-cmp](go-reductions.md) | 15 source bytes | Both runs had 733 verbose PASS records including subtests. The additional debug check and exact restoration passed. [JSON](evidence/go.json) |
| [18 asset checkouts](assets-optimizer.md) | 4,442,258 asset bytes | 98 changed PNGs and 111 JSON data files in memory. Pixel, metadata and token checks, without running the projects. [JSON](evidence/assets.json) |

The [asset round trip](evidence/asset-verify.json) applied 92 of those PNG and JSON changes in disposable copies of Zod, Axios and US states GeoJSON. Content checks passed and the edited files went from 7,532,769 to 4,067,166 bytes. Named undo restored all 1,339 copied files. These 3,465,603 saved bytes are included in the 18-checkout estimate. The checks exercised asset content and undo, without running the projects.

A separate [React Weather verification](evidence/weather-verify.json) checked that all three packages actually disappeared in the trial, compared every Vite output hash and left the checkout untouched. Raw build size stayed at 378,849 bytes and gzip stayed at 120,779 bytes. Application tests and browser interactions were outside this check.

These are original upstream inputs without injected dead code. The small source changes provide real correctness checks, while the much larger distribution wins come from separately measured production artifacts.

### Same 14 projects, two versions

The [paired scans](evidence/field-upgrade.json) matched all 7,448 input paths and file hashes across 64,301,822 bytes. Each version used its broadest static mode, `1.0 --deep` and `1.5 --full`. The 1.5 scan proposed **77 source changes** worth **1,821 bytes**, up from 13 worth 581 bytes. It also proposed 52 PNG and three JSON changes worth **2,042,731 bytes**. These are disjoint changes materialized in memory. An extra 84 near-duplicate matches require review and count for zero savings.

| Checkout | 1.0 source B | 1.5 source B | 1.5 asset B | 1.5 warnings |
| --- | ---: | ---: | ---: | ---: |
| Zod | 0 | 35 | 1,913,629 | 11 |
| Vue | 265 | 344 | 0 | 30 |
| Vite | 0 | 86 | 0 | 71 |
| Express | 0 | 37 | 0 | 1 |
| Flask | 0 | 162 | 57,488 | 0 |
| Gin | 0 | 37 | 0 | 1 |
| Axum | 0 | 0 | 105 | 1 |
| Axios | 0 | 96 | 65,130 | 7 |
| Requests | 0 | 32 | 4,228 | 0 |
| Redux Toolkit | 316 | 761 | 2,151 | 17 |
| Mitt | 0 | 0 | 0 | 0 |
| Nano ID | 0 | 19 | 0 | 0 |
| UUID | 0 | 0 | 0 | 0 |
| more-itertools | 0 | 212 | 0 | 0 |

The broader scan recorded 139 warnings, up from 17. These flag coverage limits such as dynamic imports. The scan protected ten generated service workers in Redux Toolkit after manual review found an explicit instruction against modification. JS/TS edits passed a syntax and binding preflight. A separate [esbuild comparison](evidence/source-compare.json) checked all 55 JS/TS proposals across 45 files. Transformed outputs matched directly on 44 files and after tree shaking on the last one. The scan did not run upstream test suites. See the separate trials above for tested changes.

Build both versions and obtain the clean checkouts pinned below. Run `node scripts/field-upgrade.mjs ../field ../built-v1.0.0 ../comparison.json` from the 1.5 checkout. Use a new output filename. The runner stops if the commit, checkout state or source digests do not match.

### Performance

In the same 1.0 host with only the semantic analyzer swapped, the median code-only scan fell 48.5% on Vue, 36.7% on Zod and 19.6% on Redux Toolkit. A separate [Fast Anything V5 workload](semantics-15.md#independent-check-with-fast-anything-v5) compared 710 Vue files with matching results in nine pairs. See the [complete timing and compiler counters](evidence/semantic.json) and [Fast V5 records](evidence/fast-v5.json).

The [verification copier](verification-speed.md) ran faster in six of eight paired trials on two large local fixtures. System load varied. These are local results with different workloads. There is no single multiplier for all projects or for a full scan.

## 1.0 historical measurements

Shrink Anything 1.0.0 scanned **7,448 files across 14 pinned projects**. The 13 eligible changes would remove an estimated **581 bytes from the source trees**. This estimate excludes review findings. Verified savings and build size require separate measurements.

These were read-only static scans. The runner did not install project dependencies, apply edits or run project tests. The [five project trials](./trials.md) document separate checks.

## Fresh-process wall time

Each scan started a fresh Node process. The table uses all 84 measurements (6 per project) and counts each checkout once. Warnings count messages and may indicate gaps in analysis. The [original batch](./evidence/field.json) and the [expanded build](./evidence/expanded.json) matched on all 14 commit IDs, input fingerprints, report digests, warnings and selected edits. Each batch contributed three runs per project. These measurements describe repeatability across builds. System load varied too much to attribute timing changes to the code.

| Project and commit | Files | Median (ms) | Min–max (ms) | Eligible | Review | Warnings |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [colinhacks/zod · 43ef1883](https://github.com/colinhacks/zod/commit/43ef1883df72bf73116cd49c5f9e5be057a6ced1) | 749 | 18,915.5 | 6,757–60,651 | 0 | 48 | 0 |
| [vuejs/core · 2f58b137](https://github.com/vuejs/core/commit/2f58b13776679d67f1de87f45e148d72ea73ef9e) | 710 | 11,641 | 8,213–133,365 | 1 | 6 | 2 |
| [vitejs/vite · 744c1c3c](https://github.com/vitejs/vite/commit/744c1c3c6a98234674b51a081467c4c17e16337f) | 3,090 | 18,655 | 7,725–57,036 | 0 | 37 | 2 |
| [expressjs/express · 43fca52d](https://github.com/expressjs/express/commit/43fca52d28a422c8be48fd489cbd4f2d6152bab6) | 215 | 4,528 | 1,735–12,091 | 0 | 0 | 0 |
| [pallets/flask · 49943b5a](https://github.com/pallets/flask/commit/49943b5a94413a530761350f04e896f76e8d620e) | 235 | 2,723 | 1,476–5,364 | 0 | 11 | 0 |
| [gin-gonic/gin · 27797b15](https://github.com/gin-gonic/gin/commit/27797b1555615c36e807deaa7fe0b8623475c425) | 134 | 2,228.5 | 945–4,529 | 0 | 1 | 0 |
| [tokio-rs/axum · de3d9b52](https://github.com/tokio-rs/axum/commit/de3d9b5265bcf389a9e3a2763fec1b3768c56bc1) | 504 | 6,278.5 | 3,148–16,542 | 0 | 65 | 1 |
| [axios/axios · 33611811](https://github.com/axios/axios/commit/336118113ba94460b58e93842315e8701163ab9f) | 535 | 8,373.5 | 2,727–61,987 | 0 | 3 | 1 |
| [psf/requests · 76dfda3d](https://github.com/psf/requests/commit/76dfda3dbbe33933fa68700320ad889a3b97aa6a) | 123 | 3,202.5 | 1,097–5,135 | 0 | 31 | 0 |
| [reduxjs/redux-toolkit · 69820b1e](https://github.com/reduxjs/redux-toolkit/commit/69820b1eeba213891b8b32c113358c8b748801c6) | 1,021 | 15,807 | 4,128–89,870 | 12 | 152 | 8 |
| [developit/mitt · 6b416705](https://github.com/developit/mitt/commit/6b41670516ed8e8b738612f60491995470aa63b3) | 13 | 3,394.5 | 994–6,722 | 0 | 0 | 0 |
| [ai/nanoid · 194748e3](https://github.com/ai/nanoid/commit/194748e3074ecf4252bde95afabf28141b83aade) | 46 | 2,541.5 | 1,242–4,842 | 0 | 2 | 0 |
| [google/uuid · 2d3c2a9c](https://github.com/google/uuid/commit/2d3c2a9cc518326daf99a383f07c4d3c44317e4d) | 33 | 1,051 | 643–4,685 | 0 | 0 | 0 |
| [more-itertools/more-itertools · dee080e1](https://github.com/more-itertools/more-itertools/commit/dee080e17b6f9130c3e381f49578caa258e08a36) | 40 | 2,094 | 1,014–6,846 | 0 | 1 | 0 |
| **Total** | **7,448** | — | — | **13** | **357** | **14** |

## Measurement limits

**Node v26.15.1 · Windows x64 · Intel Core i5-10500**. Other workloads ran on this host at the same time. CPU contention and warm filesystem caches may have affected the timings.

Wall time includes process startup, scanning and exit. It excludes checkout verification. The [raw scans](./evidence/combined.json) also record the internal scan timer. CPU time (user plus system, ms) and peak RSS (KiB) cover only the Node process. Separate native processes such as the TypeScript compiler can use additional CPU and memory.

## Reproduce the scan

From the Shrink Anything source directory, use Git with `clone --revision` support. Preview the pinned inputs first. Only the setup command with `--fetch` downloads missing repositories.

```sh
npm ci
npm run build
node scripts/field-setup.mjs ../field
node scripts/field-setup.mjs --fetch ../field
node scripts/field-setup.mjs --check ../field
node scripts/field.mjs ../field ../field-rerun.json 6
node scripts/field-summary.mjs ../field-rerun.json > ../field-rerun.md
node scripts/field-dashboard.mjs ../field-rerun.json ../field-rerun.html
```

Use a new JSON filename for an independent run. Reusing the same file resumes missing samples. The runner checks clean Git status and rejects changes in recorded revisions, input fingerprints or scan digests across repeats.

Additional evidence includes [undo checks](./evidence/undo.json), [Vue](./evidence/vue.json), [Redux Toolkit](./evidence/redux.json) and [Fast Anything](./evidence/fast.json).
