# Reduce a production build

The 1.5 optimizer targets Zod 4 and Lucide React in projects with local npm installations. It skips recognized path aliases, local package collisions and unsupported export layouts. Framework-specific resolvers and custom loaders can escape static checks.

Start with the command that actually builds your app. Put its tests and type check in the same project script. Replace `test-and-build` in these examples with that script. Use a project and dependencies you trust. Commands have your usual OS permissions.

~~~sh
shrink-anything bundle dist -- npm run test-and-build
shrink-anything bundle dist --html ../comparison.html -- npm run test-and-build
shrink-anything bundle dist --min-gzip-saved 10KiB --patch ../smaller.patch -- npm run test-and-build
git apply --check ../smaller.patch
~~~

`dist` can be a file such as `dist/worker.js`. Pick the artifact your users receive. To measure a whole directory, include production files only. A source map, test bundle or timestamped file in the measured directory counts toward both the size and stability checks.

## How a patch qualifies

1. Inspect direct imports and local ESM export tables in the installed packages. Use supported static accesses to Zod 4 factories and Lucide React icons. Group the callers of one package together. A single remaining namespace reference can keep every export live.
2. Run the original and the proposed builds in separate disposable copies. Omit the measured output first. Reject an empty output, a symlink, an input file as output, a failed check, a changed source input or a drop in a recognized passing test count.
3. Require at least one byte less raw output and no gzip increase by default. Gzip uses level 6 on each file separately. Set stricter thresholds with `--min-saved` and `--min-gzip-saved`. If a batch fails, smaller groups can be tried within `--max-runs`.
4. Rebuild the original and the accepted combination in two more clean copies. The corresponding output hashes, sizes and reported test counts must repeat. A changed input snapshot or different set of candidate imports invalidates delivery.

The result includes the source delta separately. A longer import list can produce a smaller build. The command leaves the project alone unless you supply `--write`. With `--json`, look for `status: "verified"` and the top-level `measurement.saved`. A rejected or unstable trial can include diagnostic measurements but earns no savings.

~~~sh
shrink-anything bundle dist --json -- npm run test-and-build
shrink-anything bundle dist --write --expect FINGERPRINT -- npm run test-and-build
shrink-anything status
shrink-anything undo --session SESSION_ID
~~~

Use the fingerprint from a verified bundle command. Keep the command, thresholds, exclusions and trial settings identical. The fingerprint binds the reviewed inputs, accepted IDs, output hashes and recognized pass counts. Even when the byte counts stay the same, a different selection or build invalidates the review. `--write` runs verification again and journals the accepted changes. `--patch` writes one new file outside the project. `--html` saves a self-contained build comparison, including the reasons for any rejected trial. Choose one delivery method.

For directories, each original file needs a counterpart. An output that disappears or becomes empty invalidates the trial. Common content hashes may rotate in place. The verifier checks for stale literal chunk names in HTML, CSS, JS and manifests. It cannot resolve runtime URLs. If your bundler intentionally merges chunks or renames the entire output tree, measure a stable, self-contained artifact instead.

The optimizer skips dynamic keys, escaped namespaces, ambiguous bindings and decorator metadata. Use `--exclude` to protect additional files. An installed package, an alias in your bundler and a test mock can resolve differently. Test behavior at the entry point you ship. Repeatable byte counts alone say nothing about untested paths. An exit code without a recognized test count is weaker evidence.

## Check ordinary edits against the build

~~~sh
shrink-anything verify --full --measure dist --min-gzip-saved 1KiB -- npm run test-and-build
~~~

For `verify` and `cut`, `--measure` prevents raw growth by default. Set `--min-gzip-saved 0` to reject gzip growth too. The ordinary verifier tests source reductions and does not run the separate bundle import experiment or repeat the build pair.

## Git Town Action

The [pinned production action](https://github.com/git-town/action/tree/38c9e072bf7d5ef8d9b0e787a8137510ba9d8471) bundles its real `src/index.ts` with esbuild for Node 24. Rewriting two imports added 22 source bytes. The single production output went from **2,438,724 to 1,854,750 bytes**. Gzip went from **433,984 to 353,455 bytes**. The project build, type check and 18 tests passed on every run. Each pair of corresponding artifact hashes matched.

[Run evidence](evidence/git-town.json) · [Check wrapper](../scripts/git-town-check.mjs) · [Another full build with Wrangler](research.md)

To reproduce, build Shrink, obtain a clean copy of the exact revision in `../action` and inspect the scripts. Use Node 26 and npm 11. Keep Git line endings unchanged. From this checkout run the following in a POSIX shell.

~~~sh
npm ci --ignore-scripts --prefix ../action
node dist/cli.js -C ../action bundle dist --timeout 360 --patch ../action.patch --json -- node "$PWD/scripts/git-town-check.mjs"
~~~

The checker sets npm offline during trials. No GitHub service is contacted by the benchmark wrapper. On Windows, use an absolute path for the wrapper. If Vite cannot resolve files in a temporary directory containing `#` or `!`, point `TEMP` and `TMP` at a fresh directory without those characters for this process only.

## Pinned package entries and modules

These are controlled integration cases. They exercise selected public APIs, with no external provider calls. The table shows minified ESM bytes and gzip bytes before and after the trial. Only the exact entries listed below were bundled.

| Target | Raw | Gzip | Evidence |
| --- | ---: | ---: | --- |
| @ai-sdk/perplexity 5.0.45 | 463,463 → 179,614 | 116,032 → 53,143 | Full entry, six schema cases |
| @ai-sdk/xai 5.0.60 | 545,990 → 261,112 | 135,922 → 73,687 | Full entry, six schema cases |
| @ai-sdk/openai-compatible 3.0.103 | 473,598 → 188,059 | 118,637 → 55,234 | Full entry, six schema cases |
| @ai-sdk/fireworks 3.0.107 | 491,907 → 491,740 | 123,185 → 123,204 | **Rejected**, gzip grew by 19 bytes |
| [Menu data module](https://github.com/Brian290103/saitah-website-laravel/blob/9a1fe86062195e9a0bf887ec5ce53f7233a9b4e9/resources/js/data/menu-links.js) | 722,260 → 4,336 | 109,838 → 1,320 | Five identical rendered SVGs, React external |
| [Shrink 1.0 transaction entry](https://github.com/EL4CTEO/shrink-anything/tree/v1.0.0/src/transaction) | 394,412 → 101,464 | 96,232 → 30,792 | Seven history, write and restore checks |

Each SDK trial measures the full package entry and separately bundles one schema module for the input checks. The menu result covers one module only. A full app that also uses other icons can see a much smaller improvement. The transaction entry is one internal API, and Shrink's distributed CLI is unbundled.

[Measurements and hashes](evidence/bundle.json) · [Fixture setup](../scripts/bundle-setup.mjs) · [Benchmark](../scripts/bundle-bench.mjs)

### Reproduce the six cases

Prepare separate new installation directories, one clean v1.0.0 source checkout at `../shrink-v1` and the [exact menu source](https://raw.githubusercontent.com/Brian290103/saitah-website-laravel/9a1fe86062195e9a0bf887ec5ce53f7233a9b4e9/resources/js/data/menu-links.js) at `../menu-links.js`. The setup checks its SHA-256 and the package versions. The runner executes trusted installed code locally and never calls a model endpoint.

~~~sh
mkdir ../sdk-tools ../menu-tools
npm install --prefix ../sdk-tools --ignore-scripts --save-exact esbuild@0.28.2 zod@4.6.7 @ai-sdk/perplexity@5.0.45 @ai-sdk/xai@5.0.60 @ai-sdk/openai-compatible@3.0.103 @ai-sdk/fireworks@3.0.107 @ai-sdk/provider@4.0.40 @ai-sdk/provider-utils@5.0.91 @workflow/serde@4.1.0 @standard-schema/spec@1.1.0 eventsource-parser@3.1.1 json-schema@0.4.0
npm install --prefix ../menu-tools --ignore-scripts --save-exact esbuild@0.21.5 lucide-react@0.363.0 react@18.3.1 react-dom@18.3.1 scheduler@0.23.2
node scripts/bundle-setup.mjs ../cases ../sdk-tools ../menu-tools ../menu-links.js ../shrink-v1
node scripts/bundle-bench.mjs --run ../cases ../sdk-tools ../menu-tools ../results.json
~~~

The script will not replace an existing cases directory or JSON report. Platform, package resolution and bundler versions can affect output. Compare the before and after builds from the same run.
