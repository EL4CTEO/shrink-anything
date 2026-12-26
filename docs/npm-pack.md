# Build the release tarball locally

Start from a clean, trusted Shrink Anything source checkout with Node.js 26 or newer and its bundled npm. Install the locked dependencies and compile before packing.

```sh
npm ci
npm run build
node scripts/npm-pack.mjs --out ../shrink-npm-1.5.0
```

Choose a new directory outside the checkout with an existing parent. The command stages the files under `package/` and creates `archive/el4cteo-shrink-anything-1.5.0.tgz`. It prints the npm version, byte counts, SHA-256 digest, npm integrity string and rewritten link targets. It never publishes or updates the source files. If a check fails, discard the incomplete staging directory.

## What goes into the archive

The script checks the compiled JavaScript and declarations against the source tree. It includes them with the package manifest, license, README, top-level Markdown guides, budget example and skill. The npm subprocess runs offline with scripts disabled, a private cache and isolated configuration. Every path and file size in the resulting inventory must match the stage.

Links to included files stay relative. In the staged Markdown, links to omitted files point to the source repository at the release tag. Image references use raw file URLs. The script checks local target paths and casing without visiting those URLs. In a prerelease build, links targeting `v1.5.0` will work once that tag and its files are published on GitHub.

To check reproducibility, run the staging command again with a different new destination using the same build and npm version. Compare the two `sha256` values. Only the `.tgz` is needed for installation.

For the CLI that checks the contents of other npm packages, see the [pack guide](pack.md).
