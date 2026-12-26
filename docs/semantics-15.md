# JavaScript and TypeScript scans in 1.5

## Independent check with Fast Anything V5

A second Vue experiment compared one compiled analyzer file in a fixed harness. The command starts a new Node process, discovers 710 Vue files using 1.0.0 code and runs `analyzeSemantic(project, ['code'])`. The harness hashes all file paths, protection flags and content hashes, then all findings and warnings. It does not execute Vue, start the interactive console or run the extra `--full` passes.

The development CLI of Fast Anything 5.0.0 classified the comparison as verified. Median process duration dropped from **3.457 s to 1.514 s**. All nine paired trials were faster. The stdout and correctness check matched, including the one proposal and zero warnings. Median memory readings dropped from 591,839,232 to 440,410,112 bytes. Machine load varied, so the [raw timings, controls and resource samples](evidence/fast-v5.json) are included. These are measurements of one dedicated workload.

To reproduce, build both versions, prepare Vue at `2f58b13776679d67f1de87f45e148d72ea73ef9e` and install esbuild 0.28.2 in a separate trusted directory. Use the same Node and TypeScript versions as below. Start in the 1.5 checkout.

~~~sh
node scripts/semantic-fast.mjs ../vue-check ../shrink-v1 ../field/core ../sdk-tools
cd ../vue-check/bench
node "$FAST_V5" scan --whole --focus analyzer.mjs --no-infer --test '["node","test.mjs"]' --json -- node bench.mjs
node "$FAST_V5" prepare --native --focus analyzer.mjs --session SESSION --json
~~~

`FAST_V5` is the absolute path to the development CLI. Replace `SESSION` with the scan ID. Copy `../candidate.mjs` over **only `analyzer.mjs` in the private trial directory returned by prepare**. Leave the baseline, harness and Vue checkout untouched. Use the returned attempt ID for both commands.

~~~sh
node "$FAST_V5" verify --runs 9 --session SESSION --attempt ATTEMPT --json
node "$FAST_V5" diff --session SESSION --attempt ATTEMPT --json
~~~

Rerun `npm run check` in the release tree. This comparison never applies the trial. A rerun that reports an inconclusive outcome is not evidence of a speedup.

## Measured change

The median time for a fresh `--only code` scan fell **48.5% on Vue, 36.7% on Zod and 19.6% on Redux Toolkit** when replacing the 1.0.0 semantic analyzer with the 1.5.0 analyzer in the same scan engine. All three kept exactly the same eligible edits, protected paths and warnings.

The table gives median milliseconds on Windows x64 with an Intel Core i5-10500, Node 26.15.1 and TypeScript 7.1.2. Each arrow runs from 1.0.0 to 1.5.0. The fourth column counts cold pairs where the new analyzer reduced total scan time.

| Checkout | Files (protected) | Cold scan | Faster pairs | Cold JS/TS stage | Warm scan |
| --- | ---: | ---: | ---: | ---: | ---: |
| Vue `2f58b13` | 710 (336) | 3,428.5 → 1,766 | 6/6 | 3,089.5 → 1,429.5 | 5,357 → 1,244 |
| Zod `43ef188` | 749 (350) | 4,751 → 3,007.5 | 5/6 | 3,813.5 → 2,104 | 2,118 → 1,278 |
| Redux Toolkit `69820b1` | 1,021 (287) | 3,315 → 2,664 | 4/6 | 1,979 → 1,354 | 2,278 → 1,406 |

This machine was under variable load. One cold Zod baseline took 19.9 seconds. All samples are included. Warm runs used separate blocks for the two builds, making them particularly sensitive to load changes. Vue's warm baseline exceeded its cold median.

The work counters help distinguish a reduction in compiler traffic from scheduling noise. Symbol locations count nodes passed to `getSymbolAtLocation`, including declarations. The last column gives median Node CPU time for the cold JS/TS stage in milliseconds.

| Checkout | Symbol locations | Source trees fetched | Response bytes | Node CPU |
| --- | ---: | ---: | ---: | ---: |
| Vue | 15,279 → 984 | 534 → 284 | 54,404,057 → 15,206,636 | 2,288.5 → 1,140.5 |
| Zod | 10,304 → 695 | 530 → 225 | 43,758,032 → 14,821,227 | 1,297 → 1,000 |
| Redux Toolkit | 9,397 → 651 | 673 → 447 | 35,576,511 → 11,850,793 | 1,133.5 → 938 |

Vue kept one eligible change (265 bytes). Zod kept one review item and no eligible changes. Redux Toolkit kept 12 eligible changes (316 bytes) and its existing parser warning for `AppDelegate.h`. Its review count changed from 15 to 13.

- Three imports of `formatProdErrorMessage` in the query, query/react and react entry files have explicit [build-script retention comments](https://github.com/reduxjs/redux-toolkit/blob/69820b1eeba213891b8b32c113358c8b748801c6/packages/toolkit/src/query/index.ts#L1-L3). Shrink stopped flagging them.
- [The triage client](https://github.com/reduxjs/redux-toolkit/blob/69820b1eeba213891b8b32c113358c8b748801c6/packages/toolkit/scripts/issue-triage/src/github/gh-client.ts#L8) imports `join` from `node:path`. Calls to `fields.join()` use a method on the array. Shrink now flags the unused import for review and offers no automatic edit.

## What the scanner checks

Shrink builds one TypeScript program from all readable JavaScript and TypeScript inputs, including tests and protected files. It checks syntax and binding diagnostics across that program. When a name has a single local declaration and all other occurrences are direct reads, Shrink can follow those reads to retain the declaration. Shadowed names, ambiguous uses and every potential removal still go through the checker. A property key in `fields.join()` cannot consume a local import named `join`.

The compiler sends source trees to Node on demand. A protected file can never be an edit target. Shrink requests its tree if a file-level report still needs its links or a TypeScript private method still needs evidence from other files. An ECMAScript `#method` has lexical scope. Ordinary TypeScript private methods can have callers outside the class, including tests using string keys.

The optional entry-point graph and the local declaration pass share a compiler snapshot during a combined scan. Graph analysis still reads protected consumers. The shared session rejects changed inputs and closes at the end of that scan. Verification creates a fresh compiler for its before-and-after checks.

## Cases worth checking

- In `({ x = fallback } = input)`, the checker resolves `x` as a shorthand target and `fallback` as its own read.
- In `export { local as publicName }`, only `local` supplies the export. A direct re-export from another module names that module's binding.
- JSX can cause a build to inject runtime imports. Groups containing JSX require review. Shrink retains configured JSX factory receivers, fragment factories and per-file JSX pragmas.
- Configuration lookup uses files in the scan, including relative `extends`, project references and named workspace packages with literal paths. It can follow a package's `tsconfig` field or default `tsconfig.json`. It never loads compiler plugins. External configuration packages and custom resolution can hide links.
- Comments such as `// This must remain here` and `// Do not remove` can protect a declaration used by a build transform. Prefer an explicit `@keep` annotation for intentional retention.

## Reproduce the comparison

Use Node 26 and two trusted source checkouts of Shrink Anything. Build the `v1.0.0` tag at `25ae42c8364387e67fc0bd0aa6f6dd32fac75d0b` in a sibling directory named `shrink-v1`. Build the 1.5 checkout separately. Run `npm ci` and `npm run build` in each Shrink checkout. The three field repositories require no dependency install or build.

From the 1.5 checkout, obtain the pinned inputs with `node scripts/field-setup.mjs --fetch ../field core redux-toolkit zod` if needed. Then run the offline comparison.

```sh
node scripts/field-setup.mjs --check ../field core redux-toolkit zod
node scripts/semantic-bench.mjs ../field ../shrink-v1/dist ../semantic-run.json 6 5
```

The benchmark script uses the 1.0.0 scan engine for both builds and redirects only its semantic analyzer import. This holds discovery, non-TypeScript analyzers and ranking constant. Both builds use `only: ['code']` and `cache: false`. These results describe that scope. They do not measure the optional graph, a default scan or `--full`.

Each cold pair uses two fresh Node processes in alternating order. Filesystem caches stay in place. Warm samples come from five more scans in a single process per build after an unmeasured first scan. Each warm scan reads the tree and creates a fresh TypeScript program. Node CPU and peak RSS exclude the native compiler process. Warm peak RSS is a cumulative high-water mark.

`elapsedMs` measures the scan API, including discovery. `semanticMs` spans the JavaScript and TypeScript progress stage, including the lazy import and compiler startup. Cold `wallMs` also includes process launch, loading the engine and serializing the result digest. The [raw evidence](evidence/semantic.json) includes individual samples, revisions, normalized analyzer build hashes, protected-path digests, warning text and review differences.

The script measures work in a separate untimed process. It counts calls and requested locations at the checker API, then reads TypeScript's timing dump for source trees, materialized nodes and bytes received. TypeScript can batch many locations and API calls into a single transport request.
