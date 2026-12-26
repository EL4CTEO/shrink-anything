# Anatomy of a scan

Shrink is a local TypeScript application for Node.js 26+. The terminal, CLI and MCP server share one engine. The read API exposes analysis and proposed changes. The executable owns the verification and journal workflow.

~~~text
directory → discovery → project snapshot → analyzers → proposals
             │                                │
             └─ protected usage evidence      └─ normalized findings
                                                       │
                                          select independent edits
                                                       ↓
                                             syntax preflight
                                                       ↓
                                   baseline → candidate checks in copies
                                                       ↓
                                      accepted set → recheck → journal
                                                       ↓
                                                      undo
~~~

## Why TypeScript

JavaScript and TypeScript projects need compiler-level symbol identity to distinguish imports, shadowed names, private members and references inside closures. The async TypeScript 7 API runs the native compiler in a separate process. Shrink supplies a virtual file system and disables external project code. Other grammars use local WebAssembly loaded on demand. The application has one TypeScript codebase and uses the compiler's published platform packages. Keep npm optional dependencies enabled.

Node supplies the filesystem, process control, SQLite and hashing. Its standard library also streams build output through gzip. The interactive interface uses terminal keys and ANSI sequences. HTML reports include their styles and script. No daemon, database service or account is required.

## Boundaries

| Module | Responsibility |
| --- | --- |
| `discover.ts` | Resolve the root, walk directories, apply rules, detect protected sources and record file bytes and hashes. |
| `semantic/` | Resolve JavaScript and TypeScript symbols and trace private declarations, methods and module links. |
| `surface/` | Trace individual JS/TS exports to visible consumers, including re-exports. Kept separate for manual review. |
| `revision.ts` | Read local Git blobs into a historical snapshot, analyze both trees, then pair findings without checking out files. |
| `weight.ts`, `budget.ts` | Measure output files and enforce byte ceilings independently of source-level estimates. |
| `handoff.ts` | Bind saved selections to input and edit digests, revalidate them against fresh evidence and export Git patches. |
| `languages/` | Parse non-ECMAScript sources and cross-reference names across the snapshot. |
| `inventory/` | Check dependency declarations, references to media and identical files. |
| `scope.ts` | Normalize the profile, additional entry points and cache identity across clients. |
| `graph/` | Trace JS/TS entry points, conservative reachability and internal exports using the shared compiler session. |
| `deps/` | Validate installed package graphs, synchronize manifest and lock edits and measure the regular files they remove. |
| `assets/` | Check integrity references, validate PNG data and compact JSON without parsing numbers into floats. |
| `reduce/` | Compare exact and similar function bodies and plan narrowly scoped syntax reductions. |
| `bundle/` | Check installed export evidence, group import edits and require two matching build comparisons. |
| `pack/` | Measure npm archives in disposable directories and validate the final file list. |
| `explorer/` | Render self-contained module and package browsers with local search and content security policies. |
| `edits.ts` | Validate UTF-16 ranges, compute net byte estimates and select a stable non-overlapping set. |
| `engine.ts` | Coordinate scans, preflight, checks and one-use in-process delivery. |
| `verify/` | Build fresh copies, run the supplied check, guard inputs and split failed batches. |
| `transaction/` | Enforce journal locking and preconditions for delivery, recovery and restoration. |
| `ui/`, `cli.ts`, `mcp.ts` | Present the same findings, evidence and choices across interfaces. |

A finding ID includes its rule, location, name, input hashes and edits. It can change when a file changes. The project fingerprint covers indexed paths, hashes and protection flags, including files used only as evidence. A CI baseline instead stores hashed findings and scope, permitting ordinary line movements and unrelated edits. See `baseline.ts` for its matching rules.

## Resource use

- Up to twelve files are read concurrently. The scanner streams hashes for inputs above 2 MiB. Such files and non-UTF-8 sources do not participate in text analysis. A warning identifies opaque source or config gaps.
- TypeScript requests source trees in groups of 32. Protected consumers remain visible. A file-only scope skips declaration and method symbol queries. A code-only scope skips module reporting. Snapshots and fetched trees still consume memory proportional to project size. The native compiler uses memory outside the Node process.
- The other language parsers release trees after each synchronous visit. A per-file parsing deadline can cause warnings on a busy machine. Clone analysis is review-only and uses separate grammars even for TypeScript.
- `scan --cache` keys one SQLite report by version, input fingerprint, discovery warnings and analysis scope. It still walks and hashes the tree. MCP follows the same principle in memory without writing a database. Verification rejects cache hits. If developing against changed analyzer code with the same version, run a fresh scan.
- Verification uses an unchanged baseline, then tries the whole selection. If that fails, bisection keeps the already accepted set in every later attempt. A check that stops reporting an observed passing count, drops below it, reports zero passes or mutates a guarded input fails. Full project copies, including installed dependencies, can dominate verification cost.

## Read API

Use an ESM project with Node.js 26+. TypeScript consumers need compatible `@types/node`. Include `"types": ["node"]` in `compilerOptions` when using explicit ambient types or TypeScript 7.

~~~ts
import { scan, report, select, changesFor, brief, weigh } from '@el4cteo/shrink-anything'

const result = await scan('./my-project', {
  only: ['code', 'file'],
  exclude: ['examples/**'],
})
console.log(report(result).summary)
console.log(brief(result, 6))

for (const change of changesFor(result.project, select(result.findings))) {
  console.log(change.path, change.after?.length ?? 'proposed deletion')
}

console.log(await weigh('./my-project/dist', { gzip: true }))
~~~

`scan` returns an in-memory project including source text. `report` removes the project and internal edits. Paths, names and evidence can still contain private information. `changesFor` returns buffers and preconditions in memory. It never writes files. Use the CLI or configured MCP tools to verify a change and make it reversible.

For dedicated export review call `surface(directory)`, then `report`. For a local Git comparison use `since(directory, 'HEAD')`. A build check can parse limits and infer whether compression is needed.

~~~ts
import { readFile } from 'node:fs/promises'
import { checkBudget, parseBudget, requiresGzip, weigh } from '@el4cteo/shrink-anything'

const limits = parseBudget(await readFile('budget.json', 'utf8'))
const build = await weigh('./dist', { gzip: requiresGzip(limits) })
const result = checkBudget(build, limits)
console.log(result.violations)
if (!result.ok) process.exitCode = 2
~~~

## Development checks

A clean installation is `npm ci` followed by `npm run check`. The latter runs strict checks across source and tests, compiles the package and runs Vitest. The tests cover symbol reachability, parser edge cases, discovery, conflicting edits, Unicode properties, private workspaces, partial failures, journal fault injection, terminal navigation and MCP receipts. `npm run bench -- src` emits a stable result digest for use with a profiler. For comparisons across real repositories, use [the field runner](benchmarks.md).
