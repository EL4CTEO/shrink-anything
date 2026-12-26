<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/wordmark-light.svg">
    <img src="docs/assets/wordmark.svg" alt="Shrink Anything" width="460">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@el4cteo/shrink-anything"><img src="https://img.shields.io/npm/v/@el4cteo/shrink-anything?color=2fbf87&amp;label=npm" alt="npm"></a>
  <a href="https://github.com/EL4CTEO/shrink-anything/actions/workflows/ci.yml"><img src="https://github.com/EL4CTEO/shrink-anything/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-555" alt="Apache License 2.0"></a>
  <a href="#star-history"><img src="https://img.shields.io/github/stars/EL4CTEO/shrink-anything?style=flat&amp;color=2fbf87" alt="GitHub stars"></a>
</p>

<p align="center">
  <a href="docs/languages.md">25 languages</a> ·
  <a href="docs/benchmarks.md">14 real projects</a> ·
  <a href="docs/agents.md">MCP &amp; skill</a> ·
  <a href="https://github.com/EL4CTEO/shrink-anything/releases/latest">Download</a>
</p>

# Shrink Anything V1

Find dead code, unused dependencies and unreferenced assets. Review the diff and run your tests on a copy. You choose what to remove and can undo it later.

![Reviewing unused code, an asset and a package in the Orchard demo](docs/assets/demo.gif)

In the demo, Shrink finds two functions unreachable from the rest of the app, an unused SVG and a dependency. The three edits remove **272 bytes** from the sample project. All three tests pass, then undo restores every file.

[View a still frame](docs/assets/review.png)

## Quick start

Use **Node.js 26+**. Install the CLI from the [GitHub release](https://github.com/EL4CTEO/shrink-anything/releases/tag/v1.0.0) and try it on a temporary project.

```sh
npm install -g https://github.com/EL4CTEO/shrink-anything/releases/download/v1.0.0/el4cteo-shrink-anything-1.0.0.tgz
shrink-anything demo
```

In your project folder, run `shrink-anything` to open the interactive review. On Windows, you can also unzip the [x64 bundle](https://github.com/EL4CTEO/shrink-anything/releases/download/v1.0.0/Shrink-Anything-1.0.0-Windows-x64.zip) and double-click **Open Shrink Anything.cmd**.

[Upgrading from 0.x](docs/migration.md) · [Building from source](docs/cli.md#first-run)

## Everyday use

Press **Space** to select a change, **d** to see the diff and **v** to test your selection. Press **?** for all shortcuts.

Prefer commands? Run these from your project folder.

```sh
shrink-anything scan --deep
shrink-anything plan --deep
shrink-anything verify --deep -- npm test
```

Use a test command you trust. Verification leaves the original files alone. The console asks before writing.

## Coverage

Add `--deep` for checks across [25 languages](docs/languages.md). JavaScript and TypeScript use compiler symbols. The other languages use syntax trees and project references. Ambiguous findings stay in review.

We scanned [14 open-source projects](docs/benchmarks.md), including Vue, Vite and Redux Toolkit. See [what we tested](docs/trials.md) for the actual edits and checks.

[CLI guide](docs/cli.md) · [AI agents](docs/agents.md) · [Safety](docs/safety.md) · [Apache 2.0](LICENSE) · [Credits](docs/credits.md)

## Star History

<a href="https://www.star-history.com/#EL4CTEO/shrink-anything&amp;Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=EL4CTEO/shrink-anything&amp;type=Date&amp;theme=dark">
    <img alt="GitHub stars for Shrink Anything over time" src="https://api.star-history.com/svg?repos=EL4CTEO/shrink-anything&amp;type=Date" width="100%">
  </picture>
</a>
