# Which changes make a smaller release?

One menu lost **one source byte** and **717,924 bundled bytes**. A different change shortened the JavaScript by 167 bytes and **increased gzip size by 19 bytes**. Both observations came from building real source files. A source diff alone cannot tell you what your users will download.

The first trial below used the Shrink Anything 1.5 CLI. The remaining experiments test specific transformations in memory or disposable copies, including cases the CLI should reject. We deliberately selected projects with relevant import patterns and accessible builds. These examples cannot estimate the average saving or success rate across projects. See the [CLI trials](bundle.md) and [earlier field trials](trials.md) for separate measurements.

## A complete Cloudflare Worker

The [Capacitor Stripe demo server](https://github.com/capacitor-community/stripe/tree/873ef1111e643beee27fe139dc707b8f63f4425e/demo/server) uses Zod in [request validation](https://github.com/capacitor-community/stripe/blob/873ef1111e643beee27fe139dc707b8f63f4425e/demo/server/src/api.ts) and its [Stripe adapter](https://github.com/capacitor-community/stripe/blob/873ef1111e643beee27fe139dc707b8f63f4425e/demo/server/src/stripe-client.ts). The CLI changed both imports together. The TypeScript grew by 128 bytes and the complete Worker script shrank by **591,341 bytes (36.10%)**.

| `dist/worker.js` | Original | Edited | Saved |
| --- | ---: | ---: | ---: |
| Raw bytes | 1,638,168 | 1,046,827 | 591,341 |
| Gzip bytes, level 6 | 234,283 | 151,218 | 83,065 |

Both before/after pairs produced identical fingerprints for each state. The upstream type check, lint and all 14 tests passed in all four copies. The [tests inject a fake Stripe client](https://github.com/capacitor-community/stripe/blob/873ef1111e643beee27fe139dc707b8f63f4425e/demo/server/src/app.spec.ts#L1-L31). The [Wrangler dry run](https://developers.cloudflare.com/workers/wrangler/commands/workers/#deploy) compiled locally without deploying or processing payments. We measured the emitted script alone, excluding the source map and generated README. The [sanitized CLI report](evidence/capacitor.json) includes the patch digest and both measurement pairs. It omits command output and the local patch path.

<details>
<summary>Reproduce the Worker check and patch</summary>

Start with a clean copy of [`demo/server` at commit 873ef11](https://github.com/capacitor-community/stripe/tree/873ef1111e643beee27fe139dc707b8f63f4425e/demo/server) in a scratch directory named `capserver` with LF endings. We used Windows x64, Node 26.15.1, npm 12.2.3 for `npm ci --ignore-scripts --no-audit --no-fund` inside `capserver`, and npm 11.21.3 for the checks. The lockfile supplied Zod 4.6.6 and Wrangler 4.156.0. Keep credentials and local environment files out of the copy. Review the [upstream scripts](https://github.com/capacitor-community/stripe/blob/873ef1111e643beee27fe139dc707b8f63f4425e/demo/server/package.json) before running them.

Save this as `worker-check.mjs` next to `capserver`. It only prints the dry-run confirmation from Wrangler because its normal build log lists configured bindings.

~~~js
import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
assert.equal(scripts['build:check'], 'wrangler deploy --dry-run --outdir dist')
assert.equal(scripts.typecheck, 'tsc --noEmit')
assert.equal(scripts.lint, 'eslint src')
assert.equal(scripts.test, 'vitest run')

const home = resolve(import.meta.dirname, 'cap-home')
mkdirSync(home, { recursive: true })
const env = { ...process.env, CI: 'true', NO_COLOR: '1', npm_config_offline: 'true',
  npm_config_update_notifier: 'false', npm_config_cache: resolve(home, 'cache'),
  WRANGLER_SEND_METRICS: 'false', WRANGLER_HOME: home,
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home }
for (const key of Object.keys(env)) {
  if (/^(?:CLOUDFLARE_|CF_|STRIPE_)/i.test(key)) delete env[key]
}

const build = execSync('npm run build:check', { env, encoding: 'utf8', windowsHide: true })
assert.ok(build.includes('--dry-run: exiting now.'))
console.log('--dry-run: exiting now.')
for (const command of ['npm run typecheck', 'npm run lint', 'npm test']) {
  execSync(command, { env, stdio: 'inherit', windowsHide: true })
}
~~~

From the parent directory, run the following command using Shrink Anything 1.5.0. Use a simple temporary directory path. On Windows, Vitest failed to resolve `/src/app.spec.ts` in a temporary directory containing `#`. Pointing `TEMP` and `TMP` at a dedicated scratch directory resolved this without changing the app or tests.

~~~sh
shrink-anything -C capserver --timeout 240 bundle dist/worker.js --patch "$PWD/worker.patch" --json -- node "$PWD/worker-check.mjs"
~~~

The patch and build fingerprints are useful for comparing runs. The top-level plan fingerprint includes the command arguments, which can differ between machines.

</details>

## A packaged VS Code extension

We built [Microsoft's AI Engineering Coach](https://github.com/microsoft/AI-Engineering-Coach/tree/f8117e9a53ddbcf09b7ddc4fa079d09b310c32ed) from a pinned checkout. Its [esbuild configuration](https://github.com/microsoft/AI-Engineering-Coach/blob/f8117e9a53ddbcf09b7ddc4fa079d09b310c32ed/esbuild.mjs#L22-L46) produces multiple independent bundles. Two files use Zod to validate data. Switching their 226 factory calls to named imports added 58 bytes to the TypeScript and reduced four of the six JavaScript outputs. The packaged extension saved **317,273 bytes (17.02%)**.

| Output | Original bytes | Edited bytes |
| --- | ---: | ---: |
| `canvas-host.cjs` | 1,628,310 | 1,060,363 |
| `extension.js` | 1,938,073 | 1,327,165 |
| `parse-worker.js` | 1,883,706 | 1,317,575 |
| `warm-up-worker.js` | 1,434,936 | 867,081 |
| All 64 shipped files under `dist/` | 8,588,054 | 6,275,213 |
| Complete VSIX archive | 1,863,969 | 1,546,696 |

The totals overlap. Only the last row measures the installable download. The [package excludes source maps](https://github.com/microsoft/AI-Engineering-Coach/blob/f8117e9a53ddbcf09b7ddc4fa079d09b310c32ed/.vscodeignore). Both versions passed the upstream build, type check and size budgets. Two builds and two package runs per version reproduced the same sizes and uncompressed file hashes. The VSIX contained 72 entries in both versions. All 68 other entries matched byte for byte.

**The test suite was not fully green.** Both versions failed the same [percentage display assertion](https://github.com/microsoft/AI-Engineering-Coach/blob/f8117e9a53ddbcf09b7ddc4fa079d09b310c32ed/src/webview/page-github-app-issue-credits.test.ts#L51-L52). The [formatter](https://github.com/microsoft/AI-Engineering-Coach/blob/f8117e9a53ddbcf09b7ddc4fa079d09b310c32ed/src/webview/page-github-app-issue-credits.ts#L37-L42) uses the system locale. Our Italian Windows environment produced `75,0%` where the assertion requires `75.0%`. We left the locale and tests unchanged. These are build measurements only. We would withhold a patch gated by the full suite.

<details>
<summary>Reproduce the extension experiment and verify the archive contents</summary>

Use a disposable, shallow checkout of commit `f8117e9a53ddbcf09b7ddc4fa079d09b310c32ed` with LF endings and no local changes. We used Windows x64, Node 26.15.1, npm 12.2.3 and `npm ci --ignore-scripts --no-audit --no-fund`. The lockfile supplied Zod 4.6.7, esbuild 0.28.2 and VSCE 3.9.2. The [upstream packaging workflow](https://github.com/microsoft/AI-Engineering-Coach/blob/f8117e9a53ddbcf09b7ddc4fa079d09b310c32ed/.github/workflows/ci.yml#L14-L43) uses full history. In a shallow checkout the changelog uses “Unreleased” for undated fragments. Keep this the same for both builds.

1. For the build and package commands, set [`AIC_BUILD_INFO`](https://github.com/microsoft/AI-Engineering-Coach/blob/f8117e9a53ddbcf09b7ddc4fa079d09b310c32ed/scripts/build-info.mjs#L65-L77) to the literal JSON `{"version":"0.1.0","commit":"f8117e9","dirty":false,"branch":"","builtAt":"2026-12-26T00:00:00.000Z"}`. This fixes the timestamp and Git metadata in the benchmark artifacts. Never publish a benchmark build with a synthetic stamp.
2. Run `npm run build` twice, `npm run typecheck`, then `npm run package` and `npm run check-size` twice. Save each VSIX outside the checkout. Compare uncompressed entries by path and SHA-256 because ZIP timestamps may change.
3. Apply the import planner's edits in a disposable copy. In [schemas.ts](https://github.com/microsoft/AI-Engineering-Coach/blob/f8117e9a53ddbcf09b7ddc4fa079d09b310c32ed/src/core/schemas.ts#L6), import `array boolean enum literal number object record string union` from `zod`. In [token-usage-schemas.ts](https://github.com/microsoft/AI-Engineering-Coach/blob/f8117e9a53ddbcf09b7ddc4fa079d09b310c32ed/src/core/token-usage-schemas.ts#L9), import `boolean enum number object string`. Use a separate line per binding, two spaces of indentation, a trailing comma, and the same alias convention throughout, such as `object as zObject` and `zObject(` in place of `z.object(`. Repeat the checks.

For each VSIX we sorted the entry names and concatenated one UTF-8 line per entry, with the path, a tab, the lowercase SHA-256 of the uncompressed bytes and LF. The SHA-256 of this manifest was `5c7252510b74da4194fd88052a03bb98ecb51c1c5942be647bfbc91159ee72a3` on both original runs and `8658f2f324d33e95b8703bda7d0f68ba02a94c89343bc28821f0cf9a033c3d50` on both edited runs.

We followed the [upstream unit-test instructions](https://github.com/microsoft/AI-Engineering-Coach/blob/f8117e9a53ddbcf09b7ddc4fa079d09b310c32ed/CONTRIBUTING.md#L34-L43) with [SQLite CLI](https://sqlite.org/download.html) 3.55.0 on `PATH`. We set `TEMP` and `TMP` to a dedicated scratch directory and ran `npm run test -- --maxWorkers=3 --reporter=json --outputFile=../suite.json` in each state. Sorting by file, full test name and result gave identical lists of 4,271 outcomes.

| Test scope | Original | Edited |
| --- | --- | --- |
| Full run in the Windows sandbox, 198 files | 4,259 passed, 7 failed, 5 skipped | 4,259 passed, 7 failed, 5 skipped |
| Two filesystem suites rerun with link permissions | 100 passed, 0 failed, 2 skipped | 100 passed, 0 failed, 2 skipped |

Six failures in each full run came from blocked junctions and hard links. We reran the two affected files using `npm run test -- --maxWorkers=2 src/core/image-data.test.ts src/core/parser-claude.test.ts` in a scratch directory with link support. These 102 cases overlap the first row. The decimal-format failure remained. The [Windows implementation of ICU 78.3](https://github.com/unicode-org/icu/blob/release-78.3/icu4c/source/common/putil.cpp#L1797-L1812) reads the Windows user locale. Setting `LANG` and `LC_ALL` to `en_US.UTF-8` did not change the resolved Node locale. Browser and installed VS Code end-to-end tests were outside this experiment.

</details>

## Two files in a GitHub Action

The [Git Town action](https://github.com/git-town/action/blob/38c9e072bf7d5ef8d9b0e787a8137510ba9d8471/action.yml) runs `dist/index.js`. We built that complete entry using its [own production command](https://github.com/git-town/action/blob/38c9e072bf7d5ef8d9b0e787a8137510ba9d8471/package.json), changing one use of Zod at a time.

| Source state | JavaScript bytes | Gzip bytes, level 6 | Type check | Unit tests |
| --- | ---: | ---: | --- | ---: |
| Upstream | 2,438,724 | 433,984 | Pass | 18/18 |
| Named enum factory only | 2,438,709 | 433,982 | Pass | 18/18 |
| Named enum and three destructured factories | 1,854,750 | 353,455 | Pass | 18/18 |

The first change saved only **15 bytes**. A separate `const` still read the entire module namespace. Replacing both sites saved **583,974 bytes** and **80,529 gzip bytes**. The [independent CLI run](bundle.md#git-town-action) reproduced both totals. This is why it helps to test a group of imports together. The upstream tests use mocks. We never executed the action against a live pull request.

<details>
<summary>Reproduce the three Git Town builds</summary>

Check out [commit 38c9e07](https://github.com/git-town/action/tree/38c9e072bf7d5ef8d9b0e787a8137510ba9d8471) in a disposable directory with LF endings. We used Windows x64, Node 26.15.1, npm 12.2.3 and `npm ci --ignore-scripts --no-audit --no-fund`. The lockfile supplied esbuild 0.28.2 and Zod 4.6.7. Review upstream scripts before running them. Run these checks first on the unmodified checkout, then again after each cumulative change below.

~~~sh
npm run build
node -e "const b=require('node:fs').readFileSync('dist/index.js'); console.log(b.length,require('node:zlib').gzipSync(b,{level:6}).length)"
npm run typecheck
npm run test:ci -- --maxWorkers=2 --minWorkers=1
~~~

1. In [src/locations/types.ts](https://github.com/git-town/action/blob/38c9e072bf7d5ef8d9b0e787a8137510ba9d8471/src/locations/types.ts#L1-L5), change `import { z } from "zod"` to `import { enum as zEnum } from "zod"` and the single `z.enum(` to `zEnum(`.
2. In [src/config.ts](https://github.com/git-town/action/blob/38c9e072bf7d5ef8d9b0e787a8137510ba9d8471/src/config.ts#L4-L6), replace the namespace import and the following destructuring declaration with `import { type z, object, array, string } from "zod"`. The remaining `z.infer` appears only in a type.

</details>

## Five icons in a menu

The [pinned menu module](https://github.com/Brian290103/saitah-website-laravel/blob/9a1fe86062195e9a0bf887ec5ce53f7233a9b4e9/resources/js/data/menu-links.js) reads five fixed properties of `icons` from `lucide-react`. We imported the five components by name from the same package and used those bindings directly. The [project lockfile](https://github.com/Brian290103/saitah-website-laravel/blob/9a1fe86062195e9a0bf887ec5ce53f7233a9b4e9/package-lock.json) supplied the versions.

| Isolated menu entry | Original | Named imports |
| --- | ---: | ---: |
| Source bytes, LF | 752 | 751 |
| Minified JavaScript bytes | 722,260 | 4,336 |
| Gzip bytes, level 6 | 109,838 | 1,320 |
| Inputs listed for that output | 1,453 | 10 |

We bundled the module as the sole browser ESM entry with esbuild 0.21.5, UTF-8 output, minification on, React external and source maps off. With Lucide React 0.363.0 and React and React DOM 18.3.1, all five components were present. We rendered each with `renderToStaticMarkup`, size 31 and the same accessible label, then compared the five SVG strings and all other menu fields. They matched. This measures a standalone entry. The full Laravel application may already load the same icons elsewhere.

**A version change can invalidate this edit.** In Lucide React 0.577.0 and 1.96.0, `Home` exists as a named export while `icons.Home` is absent. An automatic rewrite could introduce a component where the program previously read `undefined`. Check the original collection and the candidate export in the installed version. A successful candidate build alone misses this change in behavior. Lucide exposes the [collection, direct exports and aliases separately](https://github.com/lucide-icons/lucide/blob/main/packages/lucide-react/src/lucide-react.ts).

<details>
<summary>Reproduce the menu trial and check the rendered output</summary>

Save the linked source with LF endings as `menu-links.js` in an empty scratch directory. These commands download the pinned dependencies and disable npm installation scripts.

~~~sh
npm init -y
npm install --ignore-scripts --save-exact lucide-react@0.363.0 react@18.3.1 react-dom@18.3.1 esbuild@0.21.5
~~~

Save the code below as `menu.mjs` and run `node menu.mjs`. It builds and executes both bundles in the scratch directory. The source hash limits these substitutions to this exact module.

~~~js
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const original = readFileSync('menu-links.js', 'utf8')
assert.equal(hash('sha256', original), '8adf4d8b0b9d94be91db3f49dbda84ece0e395c71bcc2994005644a5966c9341')
const candidate = original
  .replace('import { icons }', 'import { Home, Info, List, Newspaper, Phone }')
  .replaceAll('icons.', '')
const dir = mkdtempSync('menu-trial-')
const runs = []
for (const contents of [original, candidate]) {
  const result = await build({
    stdin: { contents, loader: 'js', resolveDir: resolve('.') },
    platform: 'browser', external: ['react'], format: 'esm', charset: 'utf8',
    bundle: true, minify: true, write: false, metafile: true,
  })
  const bytes = result.outputFiles[0].contents
  const paths = Object.keys(Object.values(result.metafile.outputs)[0].inputs)
  console.log(bytes.length, gzipSync(bytes, { level: 6 }).length, paths.length)
  const file = resolve(dir, runs.length + '.mjs')
  writeFileSync(file, bytes)
  const { MenuLinks } = await import(pathToFileURL(file).href)
  assert.equal(MenuLinks.length, 5)
  runs.push(MenuLinks.map(({ icon, ...fields }) => {
    assert.ok(icon)
    const svg = renderToStaticMarkup(createElement(icon, { size: 31, 'aria-label': 'test' }))
    return { ...fields, svg }
  }))
}
assert.deepEqual(runs[0], runs[1])
~~~

</details>

## When one import keeps every locale

Zod 4.6.7 [re-exports a namespace](https://github.com/colinhacks/zod/blob/43ef1883df72bf73116cd49c5f9e5be057a6ced1/packages/zod/src/index.ts). Some bundlers retain the whole namespace even when code calls only a few factories. The [upstream fix and discussion](https://github.com/colinhacks/zod/pull/6384) describe differences between bundlers.

We bundled each package's `src/index.ts` from its published npm archive. Within that package only, we replaced direct accesses such as `z.string()` with named imports such as `string as schema_string` from the same `zod/v4` entry. We retained explicit type uses through `type z`. The table counts files rewritten during bundling. All sizes are bytes.

These are prototype results. The [CLI benchmark](bundle.md#pinned-package-entries-and-modules) scans the whole source tree and uses shorter aliases such as `zString`. It changed nine OpenAI Compatible files, eight of which appear in this experiment. The raw output sizes match across both trials. The edited gzip sizes differ by up to two bytes.

| Package | Files | Source change | Minified ESM before → after | Gzip before → after | Locale inputs before → after |
| --- | ---: | ---: | ---: | ---: | ---: |
| [@ai-sdk/perplexity 5.0.45](https://github.com/vercel/ai/tree/653886cf8a44362bb18c454aae8f36437df11049/packages/perplexity/src) | 6 | +1,896 | 463,463 → 179,614 | 116,032 → 53,144 | 64 → 1 |
| [@ai-sdk/xai 5.0.60](https://github.com/vercel/ai/tree/653886cf8a44362bb18c454aae8f36437df11049/packages/xai/src) | 23 | +6,279 | 545,990 → 261,112 | 135,922 → 73,688 | 64 → 1 |
| [@ai-sdk/openai-compatible 3.0.103](https://github.com/vercel/ai/tree/653886cf8a44362bb18c454aae8f36437df11049/packages/openai-compatible/src) | 8 | +1,441 | 473,598 → 188,059 | 118,637 → 55,236 | 64 → 1 |
| [@ai-sdk/fireworks 3.0.107](https://github.com/vercel/ai/tree/653886cf8a44362bb18c454aae8f36437df11049/packages/fireworks/src) | 3 | +430 | 491,907 → 491,740 | 123,185 → 123,204 | 64 → 64 |

**Test the whole selection.** Rewriting just seven of the eight OpenAI Compatible files saved 781 emitted bytes. The last file combined a runtime binding with a [type-only import](https://github.com/vercel/ai/blob/653886cf8a44362bb18c454aae8f36437df11049/packages/openai-compatible/src/openai-compatible-error.ts). Including it brought the total to 285,539 bytes saved. Fireworks still bundled the installed OpenAI Compatible dependency and retained the locale modules. A requirement that gzip size must stay flat or improve would reject the Fireworks result.

**Measurement scope.** Node 26.15.1 on Windows x64, esbuild 0.28.2, Node platform, minified ESM, UTF-8, no maps, one gzip level 6 stream per output. Locale counts use paths containing `/locales/` in [esbuild's output input map](https://esbuild.github.io/api/#metafile), including any index file. A second run reproduced all bundle hashes. Each entry is an independent build. Adding the rows would count shared dependencies repeatedly.

**Behavior checks.** We separately ran six valid, invalid or boundary inputs through one schema module from each package. The 24 before/after result pairs matched. We did not exercise network APIs or run upstream suites. TypeScript 7.1.2 checked the four source trees in strict mode with ES2024, ESNext modules, bundler resolution and `skipLibCheck`. Nine of 102 emitted declaration files changed. The Perplexity declarations grew by 4,682 bytes because inferred types gained inline import paths. Enabling the additional `noUnusedLocals` check produced the same five existing xAI diagnostics in both states.

### Reproduce a single module

Use an empty scratch directory. The following commands download packages. They disable installation scripts.

~~~sh
npm init -y
npm install --ignore-scripts --save-exact esbuild@0.28.2 zod@4.6.7 @ai-sdk/fireworks@3.0.107
~~~

Save the following as `compare.mjs` there and run `node compare.mjs`. The substitutions are specific to the [pinned Fireworks chat options](https://github.com/vercel/ai/blob/653886cf8a44362bb18c454aae8f36437df11049/packages/fireworks/src/fireworks-chat-options.ts). The hash check prevents applying them to different source. This reads the file without modifying it.

~~~js
import { build } from 'esbuild'
import { hash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gzipSync } from 'node:zlib'

const resolveDir = resolve('node_modules/@ai-sdk/fireworks/src')
const original = readFileSync(resolve(resolveDir, 'fireworks-chat-options.ts'), 'utf8')
if (hash('sha256', original) !== '8eed989e7c1e9632ec9683f00d25966d8447bc5997a546c9c68d47628b616416')
  throw new Error('Unexpected input')
const candidate = original
  .replace('import { z }', 'import { type z, object as schema_object, string as schema_string, enum as schema_enum, number as schema_number }')
  .replace(/\bz\s*\.(object|string|enum|number)\b/g, 'schema_$1')

for (const contents of [original, candidate]) {
  const result = await build({
    stdin: { contents, loader: 'ts', resolveDir },
    platform: 'node', format: 'esm', charset: 'utf8',
    bundle: true, minify: true, write: false, metafile: true,
  })
  const bytes = result.outputFiles[0].contents
  const paths = Object.keys(Object.values(result.metafile.outputs)[0].inputs)
  console.log(bytes.length, gzipSync(bytes, { level: 6 }).length,
    paths.filter(path => path.includes('/locales/')).length)
}
~~~

The module alone went from 384,791 to 90,147 bytes, gzip from 92,258 to 26,379, and locale inputs from 64 to one. Compare this with the Fireworks package entry above before extrapolating a saving.

## Controls that rule out broad rewrites

- **Decorator metadata.** With TypeScript 5.9.3, `experimentalDecorators` and [`emitDecoratorMetadata`](https://www.typescriptlang.org/tsconfig/emitDecoratorMetadata.html), a decorated constructor parameter typed as `z.ZodString` can carry the actual constructor into runtime metadata. Changing that import to `type z` made `design:paramtypes` contain `Object` instead. The planner skips decorated files.
- **Local module aliases.** In a control project, [TypeScript paths](https://www.typescriptlang.org/tsconfig/paths.html) redirected `zod` to a local wrapper around `zod/v4`. Its `z.string()` required nonempty input, while the named `string()` preserved the upstream behavior. An experimental rewrite saved seven raw bytes and changed empty input from rejected to accepted. Verify the actual resolver, including bundler plugins and aliases, and exercise inputs that should fail. Installed package metadata cannot prove what a custom resolver loads.
- **Bundler choice.** On Zod's [named import example](https://github.com/colinhacks/zod/blob/43ef1883df72bf73116cd49c5f9e5be057a6ced1/packages/treeshake/zod-named-import.ts), changing to `import * as z` cut esbuild output from 384,545 to 84,924 bytes. Rolldown 1.6.0 produced byte-identical 80,963-byte bundles either way. A separate control configuring German returned the expected German error. A namespace inspection using `Object.keys(z)` observed a different set of names. Vercel [reverted a namespace change](https://github.com/vercel/ai/pull/9382) and later tried [named factories](https://github.com/vercel/ai/pull/18304).
- **Shared state.** With Lodash 4.17.21, splitting two `uniqueId()` calls across the main package and a method subpath changed successive results from `1, 2` to `1, 1`. A separate `map` import also bypassed a customized `iteratee`. Even a smaller bundle can fail a behavior check.
- **Already optimized imports.** Switching the named `addDays` import from date-fns 4.1.0 to its subpath yielded the same 438-byte esbuild output. A matching locale experiment with `enUS` increased gzip by two bytes. Measure the actual entry, including side effects and any [conditional exports](https://nodejs.org/api/packages.html#conditional-exports).

## Framework entry points

Each project below had one apparent orphan in an early **1.5 development snapshot**. The framework loads that file by convention. The 1.5 release recognizes all three as entry points and proposes no module deletions in these checkouts. Both columns count reachable JavaScript and TypeScript modules. Neither column describes 1.0.

| Pinned project | File the framework needs | Early 1.5 | Release 1.5 |
| --- | --- | ---: | ---: |
| [Next.js MDX example](https://github.com/vercel/next.js/tree/6b45d4e075661ba72415f836a6a68661d3e64b7a/examples/mdx) | [`mdx-components.tsx`](https://nextjs.org/docs/app/api-reference/file-conventions/mdx-components) supplies MDX components | 4/5 | 5/5 |
| [Flowbite Remix template](https://github.com/themesberg/flowbite-react-template-remix/tree/87a1cbb75273a2394d2b4d96c043ca7c75fa59fe) | [`app/root.tsx`](https://v2.remix.run/docs/file-conventions/root/) renders the parent document | 7/8 | 8/8 |
| [Vercel SvelteKit chatbot](https://github.com/vercel/ai-chatbot-svelte/tree/9247ebb9a4bba39284e144c98b22a496c158c271) | [`src/params/authType.ts`](https://svelte.dev/docs/kit/advanced-routing#Matching) matches `[authType=authType]` in a route path | 60/61 | 61/61 |

We ran [the graph](graph.md) on identical file snapshots without installing dependencies or running project code. To check the release column, run `shrink-anything graph --json` in the pinned project directory, using `examples/mdx` for Next.js. The [comparison record](evidence/implicit-entries.json) includes file hashes and the exact groups from the development snapshot. These are three regression checks. A custom route generator can still require an explicit `--entry`.

## Deciding which files and tokens matter

For code discovery, [Knip's auto-fix](https://knip.dev/features/auto-fix) distinguishes export visibility, unused files and follow-up checks for unused local variables. An apparent orphan may still be a route, an [automatically imported Nuxt helper](https://nuxt.com/docs/4.x/guide/concepts/auto-imports) or a [Vite glob target](https://vite.dev/guide/features#glob-import). A useful regression test adds one such consumer to a previously unused file and checks that the proposed deletion disappears.

For delivery, [Size Limit](https://github.com/ai/size-limit) offers consumer budgets. A package archive has another boundary. [npm's file selection rules](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#files) include implicit files and nested ignore rules. Compare actual archives, verify the expected entry points, and record compressed and unpacked bytes separately. Disabling lifecycle scripts with [`npm pack --ignore-scripts`](https://docs.npmjs.com/cli/v11/commands/npm-pack/#ignore-scripts) requires an already built package.

### What a near-duplicate score means

The [similarity search](../src/reduce/similar.ts) indexes overlapping triples of normalized tokens. If the longer body has `L` tokens, it has `L − 2` triples. Each unit insertion, deletion or substitution disrupts at most three of those triples. For distance at most `k`, the shared count must reach `L − 2 − 3k`, counting repeated triples with their multiplicities. This is a cheap way to reject pairs. For surviving candidates, a path of cost at most `k` stays within `k` positions of the alignment diagonal. Two rows of dynamic programming suffice to check that band. See Ukkonen's papers on [q-grams](https://www.sciencedirect.com/science/article/pii/0304397592901434) and [distance-sensitive matching](https://www.cs.helsinki.fi/u/ukkonen/InfCont85.PDF).

An accepted pair has an exact token distance within the threshold. Search coverage is a separate question. Common triples, body size limits, work limits and choosing one earlier match can omit other pairs. Changing one operator in a long function can yield a very high similarity score and a very different result. A review pair carries no automatic edit or byte saving.

[OpenAI Math family 121](https://github.com/openai/math/blob/25d68c071b4859f800ddbe07a3d51f37830104d2/preprints/An-Almost-Linear-Approximation-Scheme-for-Edit-Distance-September-24-2026/paper.pdf) studies randomized estimation for one pair of strings. Its [formalization summary](https://github.com/openai/math/blob/25d68c071b4859f800ddbe07a3d51f37830104d2/lean/docs/121.md) specifies a factor of `1 + ε` with success probability at least two thirds for each fixed rational `0 < ε < 1`. After trivial cases, the [finite-input rule](https://github.com/openai/math/blob/25d68c071b4859f800ddbe07a3d51f37830104d2/preprints/An-Almost-Linear-Approximation-Scheme-for-Edit-Distance-September-24-2026/build/sections/02-geometry.tex#L89-L109) selects exact dynamic programming whenever a rounded double logarithm of input size is below `2^1000`. That covers every body size in this tool. Shrink uses the bounded check above independently. The paper supplies no speed or recall claim for this repository.

For evaluation, [SourcererCC](https://arxiv.org/abs/1512.06448) separates indexed retrieval from clone assessment and uses both real and deliberately mutated examples. [BigCloneEval](https://github.com/jeffsvajlenko/BigCloneEval) measures recall against known Java pairs. For a multilingual scanner, compare the distance check to a [full matrix oracle](../test/similarity.test.ts), then evaluate retrieval separately on held-out, labeled pairs by language. Include renamed locals, changed literals, repeated boilerplate and intentionally different operators. Counts from the [field corpus](benchmarks.md) cannot establish precision or recall.
