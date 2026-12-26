# Redux Toolkit import check

This trial asks whether removing 15 unused type bindings in seven RTK Query files changes any JavaScript emitted by TypeScript 7.1.2. It also checks that Shrink can restore the source tree after applying the 12 selected findings.

## Run locally

Use the built Shrink source checkout with Node 26 and its pinned dependencies installed. The runner imports the compiled engine from `dist/`. It requires a separate, clean, ordinary Git checkout of `reduxjs/redux-toolkit` at commit `69820b1eeba213891b8b32c113358c8b748801c6`. Preserve the committed LF line endings. There is no need to install Redux Toolkit dependencies.

Run this command from the Shrink repository root, substituting the path to your checkout.

```sh
node scripts/redux/run.mjs ../redux-toolkit
```

An optional second argument selects an existing writable output directory outside Redux Toolkit. By default the runner creates a unique folder in the system temporary directory. It prints the folder path, sends progress messages to stderr and exits nonzero on any failed assertion.

The runner reads the checkout and works on its own copy. Keep the output private if your checkout contains local files. The copy includes untracked files and omits Git metadata. The script runs no Redux code, package manager or project test command.

## What the result means

1. `selection.json` pins the revision, SHA-256 of each input file, and the historical findings. Each selection lists the original finding ID, rule, path, line and binding names. Two codemod test fixtures are explicitly excluded. The runner matches current findings by rule, location and names, requires eligibility and records whether the original IDs still match.
2. The runner independently checks that each binding occurs only once in its file and belongs to an explicit `import type` declaration. It records the JavaScript bytes produced by TypeScript's isolated `transpileModule` API with ES2024, ESNext modules, verbatim module syntax, comments retained and source maps disabled.
3. Shrink runs the same independent `emit-check.mjs` command against an unchanged copy and a copy with all 12 findings applied together. Each of the seven JavaScript outputs must match the reference bytes, byte count and SHA-256. A changed input hash is required for every trial file.
4. After delivery to the disposable checkout, the runner repeats the JavaScript comparison. It checks every remaining type import, all source outside the type-import statements, and every untouched file. Undo then restores the session. The runner records the tree with the generated journal, archives the journal separately, and compares the complete restored path and content manifest with the original. Timestamps and permissions are outside this hash.

The historical run saved **316 source bytes**. The seven files emitted **69,028 JavaScript bytes** in every state. This check provides evidence about isolated JavaScript emission and restoration. It makes no claim about full project type checking, declaration emit, bundle size, runtime tests or the upstream test suite.

## Inspect the evidence

Read `results.json` for the verdict, input and output hashes, scan warnings and transaction details. Review `changes.patch` for the exact proposed edits. The run directory also contains `oracle.json` with the original emitted bytes encoded as Base64, intermediate scan and verification records, three full manifests, the restored project and the archived journal. The historical scan reported a separate reduction-parser warning for `query/core/module.ts`. Both selected edits in that file retained their import declarations, and its JavaScript matched byte for byte.
