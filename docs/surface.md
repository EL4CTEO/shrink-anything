# Review JavaScript and TypeScript exports

Use `surface` when a module still has callers but its export list may have grown beyond what they need.

~~~sh
shrink-anything surface
shrink-anything surface --limit 12
shrink-anything surface --format html --out exports.html
shrink-anything surface --json
shrink-anything explain <id> --surface
~~~

Replace `<id>` with the ID from the same project and repeat any `-C` and `--exclude` options. The terminal list defaults to 15 rows. Use `--format` to export the full report as HTML, SVG, Markdown, SARIF, JSON or an agent brief. Choose a new path for an output report.

## Read a finding

~~~ts
// prices.ts
export function subtotal(cents: number) { return cents }
export function format(cents: number) { return String(subtotal(cents)) }

// main.ts
import { format } from './prices.js'
console.log(format(120))
~~~

Here `main.ts` requests `format`. The only visible use of `subtotal` is inside `prices.ts`. If no external caller relies on it, the change to consider is making `subtotal` private. Deleting the function would break `format`.

Every `ts.unused-export` finding requires review. It has no edit and claims zero bytes. The evidence includes a file that references the module. A local identifier count includes the declaration and any matching spellings, even in a different scope. Check linked re-exports, public contracts and framework hooks, then test any manual change. A side-effect import such as `import './register.js'` can still be essential even if nobody requests an exported name.

## What counts as a consumer?

- Shrink inspects named, default and type imports in discovered JavaScript and TypeScript files. Tests, declaration files, generated files and files protected with `.shrinkignore` or `--exclude` still count as consumers.
- A named import usually keeps its export live even if the local import appears unused. A binding forwarded through an export list can instead be traced to downstream consumers. Dormant aliases appear together, including chains through `export *`. A star re-export omits `default`.
- A direct namespace property such as `tools.format`, a literal key or a simple object binding can identify individual names. Passing the namespace to other code or using a computed key protects all its exports. Literal `require()` and `import()` calls use the same conservative approach. For example, `const { format } = await import('./prices.js')` identifies one name.
- Resolution uses discovered files, including JS paths pointing to TypeScript sources, local package names, package imports, TypeScript and JavaScript path mappings and base URLs. It considers plausible mappings across the workspace. Ambiguous matches protect all candidates.
- Public roots include conventional entry files such as `index.ts`, declared package entrypoints and possible source matches for emitted filenames. A wildcard package export protects the package subtree. Protected modules keep their own exports and forwarded names live.

## Where the evidence stops

Only modules with an observed inbound link are candidates. Use `scan --only file` to investigate whole modules. `surface` analyzes ES module exports. It does not enumerate properties assigned to `module.exports`.

Read warnings before relying on an empty report. Incomplete discovery or syntax and binding errors can suppress the pass. An unresolved local code path or a computed load with unknown keys suppresses findings under its nearest package directory, or across the project at the root. Imports from that package still count. When the path is computed but the requested names are fixed, Shrink protects those names across the project.

Ignored files, external callers, custom loaders, dynamically generated code, cross-package dynamic loads and framework conventions can hide consumers. Embedded templates receive only a limited check for literal references. The command does not run project scripts or load configuration plugins.
