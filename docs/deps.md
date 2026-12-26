# Pruning npm dependencies

The default [inventory scan](inventory.md) lists unused declarations for review in locked projects. Use `--deps` to prepare coordinated edits for private npm apps and workspaces. The scan reads source and metadata locally. It never runs project scripts, an installer or a registry query.

~~~sh
shrink-anything deps --json
shrink-anything deps --html ../dependencies.html
shrink-anything scan --only dep --deps
shrink-anything plan --only dep --deps
~~~

`--full` also enables this pass. The rule `deps.npm-prune` groups declarations with the npm lock records their removal would orphan. Read the evidence and inspect the patch. One ID can span multiple manifests if workspace declarations share an install. Edits also stay together when independently removing the last properties of a JSON object would leave a dangling comma.

## Explore a removal

Save the offline HTML report to a new file outside the project. Use `--id <id>` to limit the measured selection. Search for a package or lock path, then choose **Direct**, **Transitive** or **Unmeasured** to narrow the results. The report traces a transitive package along one shortest dependency path. Other paths may exist. A single removal group can cover several declarations or workspace manifests.

The bars show each package’s share of measured local files. Missing measurements leave the total unknown. The manifest and lock figures count proposed text changes separately. Review items contribute to neither total. The report includes package names, versions, relative paths and finding IDs. It omits source text and raw scan warnings. Review the terminal output before sharing or applying changes.

## Verify the selection

In a **trusted project**, choose an ID and the fingerprint from your plan. Supply a check that covers the relevant build, startup and tests. The command after `--` runs with your permissions.

~~~sh
shrink-anything verify --only dep --deps --id <id> --expect <fingerprint> -- npm test
~~~

Verification runs the original check in a private copy. In each trial it applies the selected manifest and lock edits and moves the affected installed directories out of Node's resolution paths inside that copy. It sets aside npm's old hidden installation cache there. It refuses linked paths, unexpected installed versions and packages with unaccounted executables or install hooks. Missing packages stay missing. A fresh install can resolve a different layout, so also exercise a clean install in CI.

`cut` with the same options verifies again before writing the manifests and lock together. `undo` restores the edited files. Neither changes the checkout's `node_modules`. Use the project's normal installation workflow to synchronize it.

## What qualifies

- A single root `package-lock.json` in npm format 2 or 3, readable up to 8 MiB with this option. Explicit exclusions, `.shrinkignore`, hard links and protected manifests still prevent edits. Conflicting locks, unsupported workspace links and inconsistent metadata keep findings under review.
- A private manifest with readable source and a direct `dependencies` or `devDependencies` declaration. The locked version must match a supported numeric, caret, tilde or wildcard range. Workspace members must appear both as scanned manifests and local links in the root lock.
- No use found in the scanned project, including protected tests, scripts, configuration, CSS and sibling workspaces. Computed module loading can block the whole plan. The scanner preserves command providers, install hooks, optional installs, common implicit tools, direct peers and packages needed by retained consumers.
- At least one physical package must become unreachable. The graph follows the nearest locked install from each consumer, including nested versions, peers and optional peers. It retains shared packages and pre-existing orphans. Changes that could reclassify shared packages between runtime, development, optional or peer installs stay under review.

The planner deletes only selected JSON properties and their punctuation. It also checks and updates the legacy dependency tree in v2 locks. It preserves unrelated pins, integrity fields, indentation, line endings and any UTF-8 BOM.

Static analysis can miss custom loaders, external consumers, unindexed generated code and private deployment scripts. npm remains responsible for resolution. The lock-aware pass adds no support for rewriting Yarn, pnpm, Bun or npm shrinkwrap files. With `--deps` or `--full`, a missing or ignored root npm lock leaves unused npm declarations under review. The default inventory can still propose manifest-only changes in simple lock-free private apps.

## Interpret package and byte counts

A finding's `bytes` measures the proposed changes to tracked manifest and lock text. `dependencyImpact` separately describes the selected lock-backed changes using the current local installation.

~~~js
import { scan, select, dependencyImpact } from '@el4cteo/shrink-anything'

const result = await scan('.', { deps: true, only: ['dep'] })
const selected = select(result.findings)
const impact = await dependencyImpact(result.project, selected)
console.log(impact.declarations, impact.packages.length, impact.installedBytes)
~~~

Pass the original scan findings, optionally filtered with `select(result.findings, ids)`. Serialized reports omit the edit ranges needed to compute the delta.

| Field | Meaning |
| --- | --- |
| `declarations` | Number of removed manifest entries. |
| `packages` | One record per removed physical lock path, with name, version and installed bytes. Two nested versions count separately. |
| `installedBytes` | Total regular file bytes if every erased package could be measured. Otherwise `null`. |
| `measuredBytes` | Subtotal for fully measured packages. Nested installs are measured separately. |
| `unmeasured` | Number of missing, mismatched, linked or otherwise unreadable package trees. |

Measurements exclude generated command shims, npm's hidden lock and filesystem overhead. The values describe local package files. Download size, production bundle size and runtime effects require separate checks.

## Reproduce the installation checks

Three unmodified applications were scanned on Windows x64 with Node 26.15.1 and npm 12.2.3. Each original and reduced manifest/lock pair installed with `npm ci --ignore-scripts`. The reduced installations used the offline cache. The exact removed package paths and byte counts matched the predictions. Every retained package had identical file paths and SHA-256 content hashes. No npm scripts, application tests or browser sessions ran.

| Pinned application | npm lock | Direct entries | Removed packages | Of which transitive | Installed bytes removed | Manifest and lock bytes removed |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| [GPT-3 landing page](https://github.com/adrianhajdin/project_modern_ui_ux_gpt3/tree/16457b4ebf5c96aad723519a86076b8d339ce024) | v2 | 3 | 22 | 19 | 3,697,423 | 17,972 |
| [React Quiz](https://github.com/jonasschmedtmann/ultimate-react-course/tree/5c38ad0e9f5067d4a486e8ee5d7bed36268fbbb8/10-react-quiz/final) | v3 | 2 | 38 | 36 | 1,711,389 | 16,775 |
| [React Weather App](https://github.com/Shubhamgirase2004/React-Weather-App/tree/452824e2836a4ecdf47cb4a1a09617fe88d68e79) | v3 | 3 | 3 | 0 | 108,639,132 | 1,834 |

The weather app used Material UI but had no observed use of `@mui/icons-material`, `react-icons` or `@fontsource/roboto`. Its installed package files shrank from 177,356,281 to 68,717,149 bytes, **61.25%**. In a separate build check, Vite 6.2.3 transformed 477 modules twice per installation. All four builds produced the same four files with identical hashes, 378,849 bytes raw and 120,779 bytes compressed individually with gzip. The production build saved **zero bytes**. The first two apps had installation checks only.

See the [recorded comparisons](evidence/deps.json). To repeat them, start from a built source checkout of Shrink Anything. Use new disposable directories and review the pinned apps and lockfiles before installation. The first install downloads public packages. Git checkout line endings and platform-specific packages can affect totals.

~~~sh
git clone https://github.com/adrianhajdin/project_modern_ui_ux_gpt3.git ../gpt3
git -C ../gpt3 checkout 16457b4ebf5c96aad723519a86076b8d339ce024
npm --prefix ../gpt3 ci --ignore-scripts --no-audit --no-fund
node scripts/deps-bench.mjs prepare ../gpt3 ../gpt3-reduced
npm --prefix ../gpt3-reduced ci --ignore-scripts --offline --no-audit --no-fund
node scripts/deps-bench.mjs compare ../gpt3 ../gpt3-reduced

git clone --filter=blob:none --sparse https://github.com/jonasschmedtmann/ultimate-react-course.git ../react-course
git -C ../react-course checkout 5c38ad0e9f5067d4a486e8ee5d7bed36268fbbb8
git -C ../react-course sparse-checkout set 10-react-quiz/final
npm --prefix ../react-course/10-react-quiz/final ci --ignore-scripts --no-audit --no-fund
node scripts/deps-bench.mjs prepare ../react-course/10-react-quiz/final ../quiz-reduced
npm --prefix ../quiz-reduced ci --ignore-scripts --offline --no-audit --no-fund
node scripts/deps-bench.mjs compare ../react-course/10-react-quiz/final ../quiz-reduced

git clone https://github.com/Shubhamgirase2004/React-Weather-App.git ../weather
git -C ../weather checkout 452824e2836a4ecdf47cb4a1a09617fe88d68e79
npm --prefix ../weather ci --ignore-scripts --no-audit --no-fund
node scripts/deps-bench.mjs prepare ../weather ../weather-reduced
npm --prefix ../weather-reduced ci --ignore-scripts --offline --no-audit --no-fund
node scripts/deps-bench.mjs compare ../weather ../weather-reduced
~~~

The replay script targets single-package apps. `prepare` writes only the proposed `package.json` and `package-lock.json` to a new directory. `compare` rescans the original, checks those exact edits and independently walks both installed trees. It fails on unexpected removals, changed retained packages or a byte mismatch.

The optional weather build executes third-party tooling and Vite configuration. Review them first. In a disposable, offline environment, copy `src/`, `public/`, `index.html` and `vite.config.js` unchanged into the reduced directory. Run `node node_modules/vite/bin/vite.js build --config vite.config.js --outDir dist` in each app directory with a fresh output folder. Compare the output files against the hashes in the recorded comparisons. The recorded runs used a clean environment with Node network permission withheld and the installed local esbuild binary. They did not exercise the app's weather service.

### Verify the weather app through the CLI

After the original weather install above, run this from the built Shrink Anything checkout in the same trusted, offline environment. The [check](../scripts/weather-check.mjs) pins Vite 6.2.3 and the four output hashes recorded on Windows with CRLF line endings. Other checkout settings or tool versions can produce different bytes. Choose a new patch filename outside the app.

~~~sh
node dist/cli.js -C ../weather verify --deps --only dep --measure dist --min-gzip-saved 0 --timeout 360 --max-runs 1 --patch ../weather-real.patch --json -- node "$PWD/scripts/weather-check.mjs"
~~~

The [verification record](evidence/weather-verify.json) shows all three packages present in the baseline and absent in the trial, with matching manifest and lock entries. Both fresh builds matched every reference hash. The CLI exported a patch removing 1,834 source bytes and left the checkout unchanged. Raw and gzip build savings were both zero. The app has no test script. This check covers package presence and build output only.
