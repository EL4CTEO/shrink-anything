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
  <a href="docs/benchmarks.md">Real projects</a> ·
  <a href="docs/agents.md">MCP &amp; skill</a> ·
  <a href="https://github.com/EL4CTEO/shrink-anything/releases/latest">Download</a>
</p>

# Shrink Anything 1.5

Find dead code, unused packages and oversized assets. Review the diff, run your tests in a copy and keep the changes that pass. Undo a session when you need to.

![Selecting changes, checking the diff and restoring the Orchard demo](docs/assets/demo.gif)

[View a still frame](docs/assets/review.png) · [Interactive results](docs/examples/Release-1.5.html) · [What's new](CHANGELOG.md)

## Quick start

Use **Node.js 26+**. Download the 1.5.0 `.tgz` from [Releases](https://github.com/EL4CTEO/shrink-anything/releases) and run these commands from the download folder.

~~~sh
npm install -g ./el4cteo-shrink-anything-1.5.0.tgz
shrink-anything demo
~~~

On Windows x64, you can also unzip the portable bundle and double-click **Open Shrink Anything.cmd**. To run from a checkout, see [building from source](docs/cli.md#first-run).

## Everyday use

Open `shrink-anything` in a project folder. Press **f** for a full scan, **Space** to select a change, **d** to review the diff and **v** to verify it. The console asks before writing.

Prefer the command line? These three steps leave your project unchanged.

~~~sh
shrink-anything scan --full
shrink-anything plan --full
shrink-anything verify --full -- npm test
~~~

Use your own trusted test command. Checks inherit your permissions. `cut` runs the checks again and writes passing changes. `undo` restores the latest session if the files still match.

## What can I shrink?

| Goal | Start here |
| --- | --- |
| Find unused code and similar functions in [25 languages](docs/languages.md) | `scan --deep` |
| Trace JS/TS entry points and isolated modules | [`graph --html ../modules.html`](docs/graph.md) |
| Measure unused npm packages on disk | [`deps`](docs/deps.md) |
| Optimize PNGs and compact JSON data | [`scan --assets`](docs/assets-optimizer.md) |
| Inspect the actual npm download | [`pack --html ../package.html`](docs/pack.md) |
| Try smaller imports against a real build | [`bundle dist -- npm run test-and-build`](docs/bundle.md) |

`--full` combines the static passes. Package inspection and build commands run separately. Ambiguous findings stay in review.

## On real projects

| Project | What changed | Result |
| --- | --- | ---: |
| [Capacitor Stripe demo server](docs/research.md#a-complete-cloudflare-worker) | Worker JavaScript, 14 tests passed on all four builds | **36.1% smaller** |
| [Git Town Action](docs/bundle.md#git-town-action) | Production JavaScript, 18 tests passed on all four builds | **23.9% smaller** |
| [React Weather App](docs/deps.md) | Installed dependencies, identical Vite output | **61.3% smaller** |
| [Zod 4.6.7](docs/pack.md) | Repacked npm tarball excluding tests and benchmarks | **29.6% smaller** |

The measurements cover different things. [Read the evidence and rejected trials](docs/benchmarks.md) before comparing them with your own project.

[CLI guide](docs/cli.md) · [MCP and agent skill](docs/agents.md) · [Safety](docs/safety.md) · [Upgrading](docs/migration.md) · [Apache 2.0](LICENSE) · [Credits](docs/credits.md)

## Star History

<a href="https://www.star-history.com/#EL4CTEO/shrink-anything&amp;Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=EL4CTEO/shrink-anything&amp;type=Date&amp;theme=dark">
    <img alt="GitHub stars for Shrink Anything over time" src="https://api.star-history.com/svg?repos=EL4CTEO/shrink-anything&amp;type=Date" width="100%">
  </picture>
</a>
