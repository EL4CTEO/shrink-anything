# Trace JavaScript and TypeScript entry points

Use `graph` to see why a file stays in a project. Use `scan --graph` to get finding IDs for possible cuts. Both read the project without running its code.

~~~sh
shrink-anything graph
shrink-anything graph src/prices.ts --json
shrink-anything graph --html ../graph.html
shrink-anything scan --graph --only file,code
~~~

## Declare every way the app starts

Shrink looks for conventional entries such as `src/main.ts`, package entry points, application routes, startup scripts and HTML script tags. Check those roots against the production build and deployment settings. For a scheduled job or another custom launcher, add the file explicitly.

~~~sh
shrink-anything graph --entry src/site.ts --entry jobs/nightly.ts
shrink-anything scan --entry src/site.ts --entry jobs/nightly.ts
shrink-anything plan --entry src/site.ts --entry jobs/nightly.ts --id ID
shrink-anything verify --entry src/site.ts --entry jobs/nightly.ts --id ID -- npm test
~~~

Each `--entry` adds a discovered project-relative JS or TS file and enables graph analysis. Existing roots stay in place. Globs and directories cannot stand in for a file. Use `--exclude` to protect additional files while keeping them in the analysis. `--full` includes the graph and the other extended scans.

Replace `ID` with the selected finding ID or a comma-separated list. Keep the same root, entries, exclusions and filters throughout. Substitute a trusted check that exercises the affected behavior, including the production build, type checks and relevant tests. `verify` works on disposable copies. See [safety and recovery](safety.md) before applying changes.

## Read the evidence

Imagine a checkout that imports only `format` from this module.

~~~ts
// src/prices.ts
export function subtotal(cents: number) { return cents }
export function format(cents: number) { return String(subtotal(cents)) }
export function legacyLabel(cents: number) { return 'old ' + cents }
~~~

In a private app, `format` keeps `subtotal` in use. Shrink can remove the `export` keyword on `subtotal` and remove the entire unused `legacyLabel` function. A package that publishes an API or emits declarations keeps the visibility of locally used names, since a generated declaration can need them.

| Finding | What one ID covers |
| --- | --- |
| `graph.unreachable-module` | One file or a connected group outside every retained root's dependency tree. An unused caller, a helper it alone imports and any cycles between them stay together. Shared dependencies stay in the project. |
| `graph.unused-export` | An unused declaration, linked declarations and re-exports, or a change to local visibility. An erased `import type` used only by the removed declarations can be included. |

The graph report lists every affected export separately. Several names can share a finding ID. Use `explain ID --graph` with the same scope to see the actual edit. [Surface](surface.md) offers a separate review of exports, including cases with insufficient evidence for an edit.

## Follow an import path

~~~js
import { discover, inspectGraph, explainGraph } from '@el4cteo/shrink-anything'

const project = await discover('.')
const report = await inspectGraph(project, { entries: ['src/site.ts'] })
const why = explainGraph(report, 'src/prices.ts')
console.log(why.root, why.chain, why.dependents)
~~~

`inspectGraph` returns JSON-compatible module paths, sizes, root reasons, edges, deletion groups, export actions and warnings. It reads the supplied snapshot. `explainGraph` returns one shortest path from a root, direct imports, all transitive importers and the deletion group when applicable. The chain is empty for a root and for an unreachable module. Check `reachable` to tell them apart. Importers include other unused modules, so the list can be nonempty for an unreachable file.

## What protects a file?

- Tests, declaration files, generated code and excluded files remain consumers. Conventional routes and tooling, retention comments, global scripts and modules with possible initialization effects can also keep entire dependency trees alive.
- Frameworks can load modules without source imports. The graph keeps Remix and React Router app roots, Next.js MDX components and special route files, SvelteKit parameter matchers, Astro actions and Netlify Edge Functions. See the [pinned framework checks](evidence/implicit-entries.json).
- Literal `module.export` handlers in recognized Serverless and AWS SAM descriptors retain matching modules, including possible source files for compiled paths. A detected handler that cannot be resolved blocks graph edits in its package. Custom deployment templates and plugins can still require explicit entries.
- Resolution considers relative paths, directory indexes, JS imports of TS sources, platform variants, package names, package imports, conditional exports, compiler paths and base URLs. Local configuration inheritance can span discovered workspace packages. Ambiguous matches protect all candidates.
- Conventional `$lib`, `#shared`, `@`, `~`, `@@` and `~~` aliases also check possible directories in the importing package. An inferred alias keeps the whole target API. Declare custom aliases in the project's compiler paths or retain the target with `--entry`.
- Named, default and type imports keep the corresponding names. Public barrels preserve forwarded exports. Namespace access, literal dynamic loads, CommonJS loads and recognized embedded scripts protect the entire target API. A bounded glob or template can protect its whole directory.
- For Vite `import.meta.glob`, the graph resolves a literal `base` starting with `./` or `../` from the importing file, and one starting with `/` from the package root. Absolute patterns still start at the package root. Arrays keep all possible positive matches. Computed bases, spreads and unresolved options block graph edits in the importing package.
- Named publishable packages without a resolved, closed export map retain their modules. Wildcard public exports also keep the package. Graph edits require a recognized or explicit application entry in the package.
- Read warnings before interpreting the counts. Incomplete discovery can suppress all graph edits. Syntax errors, invalid configuration, unresolved local code paths, unbounded computed imports and virtual loaders can suppress edits in their package. Shrink also retains files when it cannot establish how they load.

The graph does not execute bundler plugins or inspect external consumers. It cannot prove the absence of dynamically generated paths, implicit framework hooks, cross-package computed loads or references from ignored files. Keep those targets with `--entry` or `--exclude`. If the entry set is uncertain, investigate the report before selecting edits.

## Compare selected JS and TS edits

The [source comparison](evidence/source-compare.json) covers the 14 pinned field checkouts, nine containing JS or TS. Across 3,964 JS and TS files, the combined `--graph --deep --only code,file,simplify` scan selected **55 edits in 45 files**, saving 1,378 source bytes without manual exclusions.

Single-file esbuild transforms produced identical bytes for 44 files with tree-shaking disabled. Vue's `scripts/release.js` matched after an extra tree-shaking pass removed the unused `isCorePackage` helper. These comparisons check emitted code. They cannot establish type compatibility or runtime behavior.

From a built checkout, supply the clean inputs pinned by [field-setup](../scripts/field-setup.mjs) and a trusted standalone esbuild executable outside those inputs. The recorded run used esbuild 0.27.4. The [script](../scripts/source-compare.mjs) checks the revisions offline, applies edits in memory and writes JSON to standard output. It runs no project code.

~~~sh
node scripts/source-compare.mjs ../field /path/to/esbuild > ../source-compare.json
~~~

## Reproduce the drawDB comparison

At [drawDB revision `1edeef1`](https://github.com/drawdb-io/drawdb/tree/1edeef194d01603dab9ec3366f14a77785043f72), the graph retained 262 of 264 JS modules. Two files had no path from the retained roots. Removing `src/animations/SlideIn.jsx` and `src/data/surveyQuestions.js` saved 1,331 source bytes. Seven local visibility changes saved another 49.

The [comparison record](evidence/graph.json) contains the checkout fingerprint, nine finding IDs, input paths, external requests and each emitted file's SHA-256 digest. The Windows checkout used CRLF. Different line endings can change the IDs and byte counts.

~~~sh
git clone --no-checkout https://github.com/drawdb-io/drawdb.git drawdb
git -C drawdb -c core.autocrlf=true checkout --detach 1edeef194d01603dab9ec3366f14a77785043f72
shrink-anything -C drawdb graph --json
shrink-anything -C drawdb scan --graph --only file,code --json
~~~

On the same fingerprint, version 1.0.0 with the file and code filters had zero eligible changes and three review findings, including the ESLint configuration. Version 1.5.0 with the graph enabled kept that config and proposed nine edits. All nine passed in one trial with the following check. Run it only on a trusted checkout, using a trusted standalone esbuild 0.27.4 executable. Confirm the IDs match your scan first.

~~~sh
shrink-anything -C drawdb --graph --only file,code --max-runs 1 --id f4194ef74721,524a44ce7a80,92a76ce1c1db,025b6d6754d2,42d16c4e41d6,2300ed681c16,338c71cfa61f,7cc6b1ac1d0f,6145ff7da97f verify --measure dist -- esbuild src/main.jsx --bundle --packages=external --format=esm --platform=browser --jsx=automatic --loader:.js=jsx --loader:.png=file --loader:.svg=file --outfile=dist/app.js
~~~

The size gate permits an unchanged build. Both build fingerprints matched, and gzip totals were 1,293,436 bytes in both copies. For the independent file-by-file comparison, use two isolated copies of the checkout. Apply only the selected nine edits to the second copy, then run this command in each copy.

~~~sh
esbuild src/main.jsx --bundle --packages=external --format=esm --platform=browser --jsx=automatic --loader:.js=jsx --loader:.png=file --loader:.svg=file --metafile=metadata.json --outfile=dist/app.js
~~~

Compare input paths and external requests in both metafiles, then compare the paths and hashes of the files in `dist`. Both runs had **278 local inputs, 61 distinct external requests and 21 byte-identical output files** totaling 3,706,136 bytes. Source shrank by 1,380 bytes. Bundle size stayed the same. This comparison left third-party imports external and did not run the app, its Vite plugins or its tests.
