# Portable Windows app

Extract the entire Windows x64 archive into a short path such as `C:\Tools\Shrink`. Install x64 Node.js 26 or newer with its bundled npm. The app already contains its production dependencies, including the native TypeScript compiler. Leave the folder structure intact.

Double-click `Open Shrink Anything.cmd` for the interactive UI, or run these commands from PowerShell in the extracted folder.

```powershell
.\shrink-anything.cmd doctor
.\shrink-anything.cmd demo
.\shrink-anything.cmd scan -C C:\Code\my-project
.\shrink-anything.cmd deps -C C:\Code\my-project
.\shrink-anything.cmd pack -C C:\Code\my-project --review tests,benchmarks
```

Point `deps` at the project's source checkout. Scanning the app folder itself can produce review suggestions because the scanner ignores generated `dist` files and the app omits its own development sources. For `pack`, build the target package first. Both launchers resolve the CLI relative to their own location.

## Stage a release

In a clean, trusted source checkout on Windows x64 with the same Node.js prerequisite, install the locked dependencies and compile once. Choose a new folder outside the checkout whose parent already exists.

```powershell
npm ci
npm run build
node scripts/portable.mjs --out ..\Shrink-Anything-Windows-x64
```

The staging script uses the local installation without fetching anything or running install hooks. It checks the package lock and build inventory, rejects links and refuses to reuse a destination. It writes regular files only under the newly created folder. If copying or verification fails, discard that incomplete folder and choose a new destination. A successful run prints JSON. Archive the resulting directory separately, including hidden files and dot directories.

## What the measurements cover

- `before` counts the same app files and staged guides with the full Windows production packages and their npm command shims. `included` counts the files staged. Both report uncompressed bytes. `omitted` groups the difference by reason.
- `unusedGrammars` counts only the unused binaries in the reviewed grammar package. The script runs every parser and records the actual resolved WASM paths, including the separate TSX grammar and Lua shared by Luau.
- `parserDevelopment` covers the alternate debug build, intermediate artifacts and parser sources in the pinned web-tree-sitter package. The CLI uses the default runtime.
- `testSources` covers selected test and benchmark files in the exact Zod, qs and fast-uri versions checked in the [npm packaging exercise](pack.md). Unreviewed versions keep their files. License and notice files stay in place.
- `fingerprint` hashes sorted relative paths and file content hashes. `health` comes from running the staged CLI's `doctor --json` command. The script requires the native compiler and all language probes to pass.

The app includes the original manifest and lock, launchers, compiled JavaScript and declarations, plugin metadata, skills, guides and budget example. The README wordmarks, demo GIF and screenshots work offline. For larger reports, evidence files and source links, the staged guides point to the matching release tag on GitHub. Those links require an internet connection and a published tag.

Use the source checkout for development, benchmarks, tests and the full dependency distributions, including alternate parser builds. The [npm release archive](npm-pack.md) has a separate inventory.
