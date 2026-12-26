# Field benchmarks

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
