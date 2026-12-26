# Lossless asset optimization

`--assets` looks for smaller encodings of PNGs and JSON data, including files your application uses. `--full` includes the same pass. Both require the usual verification step before writing.

## Review a change

Run these commands from the project directory. Replace `ID` with an `assets.png` or `assets.json` finding from the scan. The asset category also includes [inventory findings](./inventory.md), so selecting IDs lets you keep the scope to recompression and compaction.

```sh
shrink-anything --assets --only asset --json scan
shrink-anything --assets --only asset --id ID plan
shrink-anything --assets --only asset --id ID verify -- npm test
shrink-anything --assets --only asset --id ID cut -- npm test
shrink-anything undo
```

Use a trusted project check that exercises the assets. The example uses `npm test`. Verification runs the check on a baseline and a changed copy. `cut` verifies again before applying the selection. `undo` restores the latest session, including the original binary bytes.

For a read-only look at an existing build, point the scanner at that directory directly.

```sh
shrink-anything -C ./dist --assets --only asset --json scan
```

The usual project walk skips nested build output like `dist`. A rebuild may replace edits to its output, so prefer an upstream source change when possible.

## What stays the same

**PNGs.** Only the consecutive image-data chunks (`IDAT`) can change. The optimizer checks the signature, framing, CRCs, header, palette and image stream. It decodes the filters, tries alternative filters and zlib settings, then decodes the actual candidate again. On large images it probes strips to choose which strategies to try in full. Every accepted image must have identical decoded rows, including sample bits under transparent pixels and packed row padding. The header, palette, transparency, color profiles, text and all other chunks keep their exact bytes and order. The optimizer leaves embedded metadata payloads compressed.

All 15 standard color and bit-depth combinations are supported for static, noninterlaced PNGs. Animated images, interlacing, nine-patch filenames, unrecognized critical or unsafe-to-copy chunks, extra streams and trailing junk are skipped. The [PNG specification](https://www.w3.org/TR/png-3/) describes the filtering and chunk-copy rules. The optimizer uses Node's built-in zlib and accepts only strict reductions. It makes no claim to find the smallest possible encoding.

**JSON.** Only spaces, tabs, carriage returns and line feeds outside strings can be removed. Both inputs and results must parse. The byte scan preserves Unicode, an initial UTF-8 BOM, escaped strings, key order, duplicate keys and exact number spellings, including `-0`, wide integers and exponents. Comments, trailing commas and invalid UTF-8 are skipped.

- Ordinary `.json` files must be under a directory named `data`, `dataset`, `datasets`, `locale`, `locales`, `lang`, `translation`, `translations`, `i18n` or `l10n`. Common manifests, lockfiles, settings and configuration names are excluded.
- `.geojson`, `.topojson` and text `.gltf` files can live elsewhere. They also need a recognizable top-level structure for that format. The project check remains responsible for complete schema validation. Binary `.glb` files are untouched.

## Integrity and limits

Changing the raw bytes changes the file's digest. The optimizer checks readable project files for SHA-256 references, Subresource Integrity values and filenames in service-worker, precache, revision and checksum records. It skips common hash-shaped names and signature or digest sidecars. It also honors discovery protections, hidden paths, hardlinks and exclusions. Known integrity manifests that cannot be read disable optimization. The scan warns when that happens or when its overall work limits are reached.

Inventory also checks integrity before proposing automatic media deletions, even during a duplicate-only scan. Matching files are flagged for review. SHA-384 or SHA-512 references trigger an additional digest check of up to 4,096 distinct inputs, each at most 8 MiB and together at most 128 MiB. Any unchecked media are retained.

These are conservative checks. A separate deployment manifest, a digest stored outside the project or a consumer reading JSON as literal text can still depend on the exact bytes. Protect such paths with `--exclude` or `.shrinkignore` and review cache invalidation before shipping.

| Scope | Limits |
| --- | --- |
| PNG input | 8 MiB, 4,096 chunks, 32,768 pixels per side, 16,777,216 total pixels |
| PNG scanlines | 24 MiB per image, 256 MiB across distinct input images per scan |
| JSON input | 2 MiB per file |
| Optimization per project | 4,096 candidates, 128 MiB of inputs, 32 MiB of replacement content |

## Measured results

The [pinned runs](./evidence/assets.json) compare original files with in-memory replacements. They measure raw file bytes. They exclude deletions, network compression, project builds and any claim that a project's own checks passed.

| Checkouts | PNGs changed / examined | PNG bytes saved | JSON files changed | JSON bytes saved | Total bytes saved |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Original 14 projects](./benchmarks.md) | 52 / 84 | 2,007,453 | 3 | 35,278 | 2,042,731 |
| Vue documentation | 25 / 32 | 342,917 | 0 | 0 | 342,917 |
| Excalidraw | 21 / 28 | 295,513 | 58 | 274,253 | 569,766 |
| Leaflet | 0 / 26 | 0 | 0 | 0 | 0 |
| US states GeoJSON | 0 / 0 | 0 | 50 | 1,486,844 | 1,486,844 |
| **All 18** | **98 / 170** | **2,645,883** | **111** | **1,796,375** | **4,442,258** |

The PNG counts include non-hidden, unprotected files that stayed unchanged. Across all 18 projects, 12,016,448 PNG bytes fell to 9,370,565. The compressed payload saved 2,638,959 bytes. Combining adjacent `IDAT` chunks saved the other 6,924 bytes of framing. For example, [Zod's Apple icon](https://github.com/colinhacks/zod/blob/43ef1883df72bf73116cd49c5f9e5be057a6ced1/packages/docs/app/apple-icon.png) fell from 479,059 to 236,021 bytes. The 111 changed JSON files, including GeoJSON, fell from 4,974,064 to 3,177,689 bytes.

## Reproduce the checks

Use the Shrink Anything source tree with development dependencies installed. The [evidence file](./evidence/assets.json) records every repository, commit, checkout command and result. The first command below fetches missing public checkouts. The second verifies the pinned inputs offline. The test only reads the checkouts.

```sh
node scripts/field-setup.mjs --fetch ../field
node scripts/field-setup.mjs --check ../field
SHRINK_ASSETS_FIELD=../field node node_modules/vitest/vitest.mjs run test/assets-png.test.ts --maxWorkers=1 --reporter=verbose --no-color
```

In PowerShell, set `$env:SHRINK_ASSETS_FIELD = '../field'` before the test command. For the four additional projects, use the clone template and pins in the evidence file, then run the same test with `SHRINK_ASSETS_FIELD` set to `../asset-field`.

The optional field test independently renders each changed PNG with the existing development dependency `@resvg/resvg-js`, checks CRCs and metadata bytes, and compares original and compacted JSON tokens with `jsonc-parser`. Each `asset-check` line reports one checkout. Results can vary with checkout line endings and the Node/zlib version. The recorded run also used Pillow and Python's JSON parser as independent cross-checks.

## Verify, apply and undo on a disposable copy

The [CLI replay](./evidence/asset-verify.json) applied a subset of the previews above and checked the actual files. All 92 replacements matched their preview hashes. Both `verify` and `cut` ran a fresh baseline and a single trial containing every selected change for that checkout.

| Checkout | Selected assets | Before | After | Bytes saved |
| --- | --- | ---: | ---: | ---: |
| Zod | 30 PNGs | 4,549,386 | 2,635,757 | 1,913,629 |
| Axios | 10 PNGs, 2 JSON files | 298,341 | 233,211 | 65,130 |
| US states | 50 GeoJSON files | 2,685,042 | 1,198,198 | 1,486,844 |
| **Total** | **92 files** | **7,532,769** | **4,067,166** | **3,465,603** |

The [replay script](../scripts/asset-check.mjs) selects only `assets.png` and `assets.json` IDs. It runs one independent comparison per selected file. For PNGs it compares rendered RGBA pixels and all non-`IDAT` bytes, and validates every chunk CRC. For JSON it compares the original spelling and order of all tokens, including duplicate keys and numeric literals. It also checks for a byte order mark. The script refuses an empty PNG render because it cannot distinguish a fully transparent image from a decoder failure.

After `cut`, the script checks that only selected files changed and that the applied bytes match the trial. It calls `undo --session` with the returned session ID. All 1,339 copied files matched their original paths and SHA-256 digests after undo. The reported counts cover asset comparisons only. The projects’ own build and test scripts were never executed.

To reproduce from the Shrink Anything source tree, install its development dependencies and build the CLI. Use fresh destinations for the public inputs. The fetch and clone commands access the network. The three replay commands run offline.

```sh
npm ci
npm run build
node scripts/field-setup.mjs --fetch ../field zod axios
node scripts/field-setup.mjs --check ../field zod axios
git -c core.hooksPath=/dev/null clone --template= --no-recurse-submodules --no-tags --depth=1 --revision=e1487ea743d0c517744bb7419376126cfec04b16 --config=core.autocrlf=true --config=core.symlinks=false -- https://github.com/glynnbird/usstatesgeojson.git ../asset-field/usstatesgeojson
node scripts/asset-check.mjs ../field/zod
node scripts/asset-check.mjs ../field/axios
node scripts/asset-check.mjs ../asset-field/usstatesgeojson
```

Use the harness on trusted clean inputs with at least one optimization. It makes a temporary copy outside the checkout, omits Git metadata, installed modules, Shrink history and common secret files, and refuses links or special files. It removes its temporary copy on completion. Compare the printed `changeDigest`, `beforeTree` and `restoredTree` with the recorded values. Different checkout settings or Node/zlib versions can change the raw bytes.
