# What passed on real projects

The [repository benchmark](benchmarks.md) counts static findings on pinned checkouts. The following experiments tested specific changes in disposable copies. The Vue and Redux Toolkit trials reproduced the original patch hashes after the scanner's fixture protections and grammars were refined. The seeded trials used earlier v1 development builds.

## Changes found in original source

| Repository | Edit and outcome | What the check covered |
| --- | --- | --- |
| [Vue core](https://github.com/vuejs/core/blob/2f58b13776679d67f1de87f45e148d72ea73ef9e/scripts/release.js#L92-L103) | Removed an unreferenced private arrow function from `scripts/release.js`. 265 fewer source bytes. | `node --check` passed on both versions. The release script was never executed. |
| [Redux Toolkit](https://github.com/reduxjs/redux-toolkit/tree/69820b1eeba213891b8b32c113358c8b748801c6/packages/toolkit/src/query/core) | 12 findings removed 15 unused type bindings in 7 files. 316 fewer source bytes. | Isolated TypeScript 7.1.2 output was byte-identical across all seven files. |

In Vue, a direct search of the 710-file checkout found the name `isCorePackage` only at its declaration. Independent patch replay reproduced the delivered hash. The change left two consecutive blank lines. No application tests or formatter ran. After undo, every tracked file matched. [Vue evidence](evidence/vue.json)

In Redux Toolkit, the affected files went from 114,649 to 114,333 source bytes. The emitted JavaScript totaled **69,028 bytes in every state**. That is zero observed saving in emitted JavaScript. No Redux code, package manager, upstream tests, declaration emit or project type check ran. Type-only imports can affect global types. A full type check is still necessary before proposing this upstream. After undo, 1,031 files matched the original tree, excluding Git and the local journal. The scanner indexes a subset of those files. [Redux evidence](evidence/redux.json)

Earlier results also surfaced intentionally unused names in Vite's playground and Redux Toolkit's codemod test fixtures. The scanner now protects those paths. This corpus influenced the rules. Treat it as a regression suite. Measuring precision or recall would require a separate labeled corpus.

## Deep scans and language fixtures

The [deep scan](evidence/deep-field.json) and [default scans](evidence/combined.json) covered the same 14 revisions and project fingerprints, with 7,448 indexed files including 4,312 protected files. Both modes selected the same 13 eligible IDs in Vue and Redux Toolkit, totaling **581 estimated source bytes**. Deep mode raised the manual review count from 357 to 375, with 17 additional findings in Requests and one in Axum. It recorded 17 warnings across seven projects, compared with 14 across five in the default runs. Each project had one deep scan and six default samples. These runs do not establish a timing advantage.

The deep field scans identified files under 11 language labels. A separate [language check](evidence/languages.json) covered all 25 supported labels, including CSS, with one synthetic example each. In every case the named edit removed the target in memory, the result parsed again and the original file stayed unchanged. Adding a live exported call in JavaScript and TypeScript or a mention in `links.json` for the other 23 prevented selection. These checks cover the named examples only. They ran no project builds or runtime suites.

## Real suites with seeded changes

The runner first checks each unchanged project. It then inserts a private probe only into a disposable copy. The purpose is to test detection, checking and recovery against real code. The amount inserted is **excluded** from estimates of upstream savings.

| Repository | Unchanged project | Result with the probe |
| --- | --- | --- |
| [Nano ID](https://github.com/ai/nanoid/tree/194748e3074ecf4252bde95afabf28141b83aade) | 91 Node tests passed | 51-byte probe removed. All 91 passed before and after the edit. Undo restored the seeded tree. |
| [Google UUID](https://github.com/google/uuid/tree/2d3c2a9cc518326daf99a383f07c4d3c44317e4d) | 212 Go pass records including subtests | 49-byte probe removed. The count held and undo restored the seeded tree. |
| [more-itertools](https://github.com/more-itertools/more-itertools/tree/dee080e17b6f9130c3e381f49578caa258e08a36) | 945 Python tests ran, 927 passed and 18 skipped | The analyzer kept the private probe under manual review. No automatic change was attempted. |

See the [suite commands, counts and restoration hashes](evidence/undo.json). A [second run on the expanded build](evidence/undo-expanded.json) reproduced the decisions and passing counts on all three projects. A probe is one specific pattern. Passing it does not establish how the scanner handles all dynamic code.

## Individual export visibility

On the pinned Redux Toolkit working tree, the dedicated `surface` command returned 91 exports for review. Each carries zero removable bytes and no edit. An opaque loader suppressed results in one package. The analyzer also protected fixed property names read from computed paths. See the [interactive evidence](examples/Redux-Exports.html). These results are separate from the 164 findings in the [ordinary scan](examples/Redux-Toolkit.html).

## Moving a selection between checkouts

On the same Redux Toolkit revision, a 524-byte saved plan reproduced 12 eligible IDs across seven files in a matching copy. Git checked, applied and reversed a 4,473-byte patch there. The proposed contents matched the in-memory edits and all 1,021 indexed files matched the original after reversal. A mismatched scope and a changed snapshot were both refused. This checks portability and restoration. For the separate transpilation experiment see the original-source trial above. [Plan and patch evidence](evidence/handoff.json)

## Repeated agent inspections

The server stores one in-memory analysis result per workspace. Each inspection walks the tree, hashes the indexed files and checks scan options and discovery warnings. It reuses findings only when the inputs still match. Changes and verification require fresh analysis.

On the pinned Redux Toolkit checkout, `node scripts/inspect-bench.mjs ../field/redux-toolkit 5` measured **10.191 s** for the first read. Five further inspections took **2.291 s** at the median, with a range of 1.771–4.187 s. All six result digests and fingerprints matched. The test measures the reader in one process, excluding transport. It is a single sequence on a shared machine with warm filesystem caches. A full command from a new process has different costs. [Inspection samples](evidence/inspections.json)

## Fast Anything V5

Fast Anything profiled a development snapshot of Shrink running a fresh scan of [Zod](https://github.com/colinhacks/zod/tree/43ef1883df72bf73116cd49c5f9e5be057a6ced1). The workload printed a digest over the summary, findings and warnings. An isolated trial overlapped TypeScript analysis with syntax-based reduction analysis. Its stdout matched. It won **2 of 9** paired rounds and did not clear the noise threshold. The verdict was **inconclusive**. The change stayed in a private copy and was never applied. There is no speedup claim. [V5 measurements](evidence/fast.json)

A second V5 experiment measured four MCP requests against Redux Toolkit using the SDK's in-memory transport. The workload asked for eligible findings, an explanation, a proposed patch and review findings. A private trial added reader reuse to a development handler that always reanalyzed the project. Its digest matched in all three pairs. The trial was faster in three of three rounds, but the 95% lower bound of 1.132× fell short of the noise threshold of 1.334×. V5 classified this run as **inconclusive**. No V5 patch was applied. The production reader separately reports its reuse status and has tests for changed inputs. [MCP trial and samples](evidence/fast-mcp.json)

The [nine-pair repeat](evidence/fast-mcp-repeat.json) on the same Redux Toolkit revision cleared the timing threshold. The reader trial won all nine pairs and matched the output digest. Median wall time for the four requests fell from **9.778 s to 3.906 s**. V5 marked the **2.50×** speedup as verified for this workload, with a bootstrap interval of 2.26×–3.03×. The patch stayed in a disposable copy. This measures repeated requests in one process. It gives no estimate of cold scan speed or source bytes removed.

To exercise the current handler use `node scripts/mcp-bench.mjs ../field/redux-toolkit`. The digest excludes elapsed time and the reuse flag.

## Replay with a built source checkout

Use the pinned [field setup](benchmarks.md) first. Run the following separately from the static timing loop. The two checks on original source use Node and the local TypeScript dependency. Outputs include patch files. Historical records refer to their original harnesses and patch filenames. Current runners reproduce the checks and save new evidence.

~~~sh
node scripts/field-vue.mjs ../field/core --out-dir ../vue-evidence
node scripts/redux/run.mjs ../field/redux-toolkit
~~~

The next command **executes third-party tests** in temporary directories. Review and trust the projects first. It needs Node, Python and Go on PATH. The runner disables Go module downloads. It may need a writable Go build cache. Git checkout line endings can affect byte counts and finding IDs.

~~~sh
node scripts/field-undo.mjs ../field/nanoid ../field/more-itertools ../field/uuid
~~~
