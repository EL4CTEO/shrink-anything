# Build budgets

Use `weigh` after a successful build to cap the size of the files you ship. The command accepts a directory or a single file. It reports every exceeded limit and exits with code **2**. A value exactly on the limit passes.

## Record a starting point

For a working example, open the [compiled CLI report](examples/Shrink-Build.html) in a browser. The [example limits](examples/budget.json) leave room for changes. They cover the compiled `dist` directory, including declaration files. Dependencies and packaging are outside that measurement.

Build a representative release, then save its measurements once.

```sh
shrink-anything weigh dist --gzip --save-budget build-budget.json
```

The new file contains exact integer ceilings for the whole build and each kind present. It omits filenames and content. Saving without `--gzip` leaves out gzip limits. Choose a new file in an existing folder outside the measured output so future measurements stay comparable. Saving never overwrites an existing file.

Review the limits, delete any you do not want to enforce and commit the file. In CI, rebuild from a clean output folder and run the check.

```sh
shrink-anything weigh dist --budget build-budget.json
```

The build path and optional `--against` path resolve under `-C`. Budget paths always resolve from the shell's working directory. Use one of `--save-budget` or `--budget` per run.

## Choose limits

For example, this budget caps the full build at 3 MiB and JavaScript at 220 KiB compressed. It also disallows duplicate bytes and source maps.

```json
{
  "version": 1,
  "bytes": "3 MiB",
  "duplicateBytes": 0,
  "groups": {
    "JavaScript": { "gzipBytes": "220 KiB" },
    "Source maps": { "files": 0 }
  }
}
```

| Key                | What it limits                                                                     | Also available per kind |
| ------------------ | ---------------------------------------------------------------------------------- | ----------------------- |
| `bytes`            | Sum of all raw file sizes, including copies                                        | Yes                     |
| `gzipBytes`        | Sum of independent level-6 gzip streams, including one header and trailer per file | Yes                     |
| `files`            | Number of files, including empty files                                             | Yes                     |
| `duplicateBytes`   | Raw bytes in identical copies after the first copy of each file                    | No                      |
| `largestFileBytes` | Raw size of the single largest file                                                | No                      |

Any gzip limit automatically enables compression measurements. Pin the Node version in CI for repeatable results. Actual transfer sizes depend on server compression and caching.

Group names are case-sensitive. Use `Archives`, `CSS`, `Data`, `Fonts`, `HTML`, `Images`, `JavaScript`, `Media`, `Other`, `Source maps` or `WebAssembly`. Each absent kind measures zero. A new kind without its own limit still counts toward whole-build limits. The command includes hidden files, skips `.git` and `.shrink` entries and rejects links in the build. An empty directory can pass these upper bounds. Check separately that your build produced the expected artifacts.

Use a regular UTF-8 JSON file up to 64 KiB with `"version": 1` and at least one limit. Unknown or repeated keys, empty groups, comments and trailing commas are errors.

- Use nonnegative whole JSON numbers for counts and raw bytes. Omit signs, decimals and exponents.
- Byte fields also accept strings like `"512"`, `"512 B"`, `"48 KiB"`, `"1.25 MiB"` and `"2 GiB"`. Units are case-insensitive powers of 1024. Fractional KiB, MiB and GiB allow up to 20 decimal places and round down to whole bytes.
- The largest accepted count or byte value is 9,007,199,254,740,991.

## Read a CI result

```sh
shrink-anything -C web weigh dist --against previous-dist --budget build-budget.json --json
```

The budget applies to the current build under `web/dist`. The optional comparison with `web/previous-dist` appears separately in `change`. Standard output retains the usual weight fields. Checking adds a top-level `budget` object, shown here on its own.

```json
{
  "ok": false,
  "checks": 4,
  "violations": [
    { "metric": "gzipBytes", "kind": "JavaScript", "actual": 225281, "limit": 225280, "over": 1 }
  ]
}
```

`checks` counts configured limits. Each violation gives the actual value, ceiling and excess in bytes or files. Per-kind failures include `kind`. A largest-file failure includes `path` relative to the build. A passing result has `ok: true` and an empty `violations` array. Saving with `--json` returns the recorded limits in `savedBudget`.

| Exit code | Meaning                                                                               |
| --------- | ------------------------------------------------------------------------------------- |
| 0         | All limits passed or a new budget was saved                                           |
| 1         | Invalid budget, unreadable build or other command error. Inspect `error` in JSON mode |
| 2         | At least one measured value exceeded its limit                                        |

## Share an offline report

```sh
shrink-anything weigh dist --against previous-dist --gzip --budget build-budget.json --html weight.html
```

Choose a new file outside the build folders. The output path resolves from your shell's current folder. You can omit the comparison, gzip or budget options. Save a new budget in a separate run.

Open the HTML file directly in a browser. It contains the measurements, any budget failures and the changes from the previous build when supplied. By-kind bars show each kind's share of raw bytes. The largest-file bars compare up to twelve files with the largest one. A separate list pairs each duplicate copy with the first matching file.

The report works offline without scripts or external assets. Review relative filenames before sharing. A budget violation still returns exit code 2, so configure CI to retain the report on failed checks.

## TypeScript

```ts
import { readFile } from 'node:fs/promises'
import { checkBudget, parseBudget, requiresGzip, weigh } from '@el4cteo/shrink-anything'

const limits = parseBudget(await readFile('build-budget.json', 'utf8'))
const current = await weigh('dist', { gzip: requiresGzip(limits) })
const result = checkBudget(current, limits)
console.log(result.violations)
if (!result.ok) process.exitCode = 2
```

`createBudget(current)` returns a new set of numeric limits for an existing measurement. No helper in this example writes to the build.
