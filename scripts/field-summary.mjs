#!/usr/bin/env node
// node scripts/field-summary.mjs <results.json> > docs/benchmarks.md
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const number = (n) => n.toLocaleString('en-US')
const count = (n) => Number.isSafeInteger(n) && n >= 0

function render(data) {
  // Read the literal pins without executing the setup CLI or invoking Git.
  const source = readFileSync(new URL('./field-setup.mjs', import.meta.url), 'utf8')
  const entries = source.matchAll(/\[\s*['"]([\w-]+\/[\w-]+)['"]\s*,\s*['"]([a-f0-9]{40})['"]\s*,?\s*\]/g)
  const pins = new Map(Array.from(entries, ([, project, sha]) => [project, sha]))
  assert(pins.size === 14, 'Expected 14 pins in field-setup.mjs')
  assert(data.workloads?.length === pins.size, 'Expected all 14 projects exactly once')
  const byName = new Map(data.workloads.map((item) => [item.project, item]))
  const runs = data.workloads[0].samples?.length
  assert(count(runs) && runs > 0, 'Expected at least one sample per project')
  const cpu = data.workloads[0].samples[0]?.nodeCpuMs !== undefined
  const totals = { files: 0, eligible: 0, review: 0, estimatedBytes: 0, warnings: 0 }
  const rows = []
  for (const [project, sha] of pins) {
    const item = byName.get(project)
    assert(item?.revision === sha, 'Missing project or unexpected revision for ' + project)
    const { samples, summary, warnings } = item
    assert(
      Array.isArray(samples) && samples.length === runs,
      'Unequal or missing sample count for ' + project,
    )
    assert(Array.isArray(warnings), 'Missing warnings for ' + project)
    const values = { ...summary, warnings: warnings.length }
    for (const field of Object.keys(totals)) {
      assert(count(values[field]), 'Missing or invalid ' + field + ' for ' + project)
      totals[field] += values[field]
    }
    const times = samples
      .map((sample, index) => {
        assert(
          count(sample?.wallMs) &&
            count(sample.elapsedMs) &&
            count(sample.peakKiB) &&
            (cpu ? count(sample.nodeCpuMs) : sample.nodeCpuMs === undefined),
          `Incomplete sample ${index + 1} for ${project}`,
        )
        return sample.wallMs
      })
      .sort((a, b) => a - b)
    const median = (times[Math.floor((runs - 1) / 2)] + times[Math.floor(runs / 2)]) / 2
    const link = `[${project} · ${sha.slice(0, 8)}](https://github.com/${project}/commit/${sha})`
    rows.push(
      `| ${link} | ${number(values.files)} | ${number(median)} | ${number(times[0])}–${number(times.at(-1))} | ${values.eligible} | ${values.review} | ${values.warnings} |`,
    )
  }

  const system = data.platform === 'win32' ? 'Windows' : data.platform
  const processor = data.processor?.includes('i5-10500') ? 'Intel Core i5-10500' : data.processor
  const machine = [system + ' ' + data.arch, processor].filter(Boolean).join(' · ')
  const metrics = cpu ? 'CPU time (user plus system, ms) and peak RSS (KiB)' : 'Peak RSS (KiB)'
  const raw = data.batches ? 'combined' : 'field'
  const provenance = data.batches
    ? ' The [original batch](./evidence/field.json) and the [expanded build](./evidence/expanded.json) matched on all 14 commit IDs, input fingerprints, report digests, warnings and selected edits. Each batch contributed three runs per project. These measurements describe repeatability across builds. System load varied too much to attribute timing changes to the code.'
    : ''
  return `# Field benchmarks

Shrink Anything ${data.shrink} scanned **${number(totals.files)} files across 14 pinned projects**. The ${number(totals.eligible)} eligible changes would remove an estimated **${number(totals.estimatedBytes)} bytes from the source trees**. This estimate excludes review findings. Verified savings and build size require separate measurements.

These were read-only static scans. The runner did not install project dependencies, apply edits or run project tests. The [five project trials](./trials.md) document separate checks.

## Fresh-process wall time

Each scan started a fresh Node process. The table uses all ${runs * pins.size} measurements (${runs} per project) and counts each checkout once. Warnings count messages and may indicate gaps in analysis.${provenance}

| Project and commit | Files | Median (ms) | Min–max (ms) | Eligible | Review | Warnings |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
${rows.join('\n')}
| **Total** | **${number(totals.files)}** | — | — | **${number(totals.eligible)}** | **${number(totals.review)}** | **${number(totals.warnings)}** |

## Measurement limits

**Node ${data.node} · ${machine}**. Other workloads ran on this host at the same time. CPU contention and warm filesystem caches may have affected the timings.

Wall time includes process startup, scanning and exit. It excludes checkout verification. The [raw scans](./evidence/${raw}.json) also record the internal scan timer. ${metrics} cover${cpu ? '' : 's'} only the Node process. Separate native processes such as the TypeScript compiler can use additional CPU and memory.

## Reproduce the scan

From the Shrink Anything source directory, use Git with \`clone --revision\` support. Preview the pinned inputs first. Only the setup command with \`--fetch\` downloads missing repositories.

\`\`\`sh
npm ci
npm run build
node scripts/field-setup.mjs ../field
node scripts/field-setup.mjs --fetch ../field
node scripts/field-setup.mjs --check ../field
node scripts/field.mjs ../field ../field-rerun.json ${runs}
node scripts/field-summary.mjs ../field-rerun.json > ../field-rerun.md
node scripts/field-dashboard.mjs ../field-rerun.json ../field-rerun.html
\`\`\`

Use a new JSON filename for an independent run. Reusing the same file resumes missing samples. The runner checks clean Git status and rejects changes in recorded revisions, input fingerprints or scan digests across repeats.

Additional evidence includes [undo checks](./evidence/undo.json), [Vue](./evidence/vue.json), [Redux Toolkit](./evidence/redux.json) and [Fast Anything](./evidence/fast.json).
`
}

try {
  assert(process.argv.length === 3, 'Usage: node scripts/field-summary.mjs <results.json>')
  const path = process.argv[2]
  process.stdout.write(render(JSON.parse(readFileSync(path === '-' ? 0 : path, 'utf8'))))
} catch (error) {
  console.error('field-summary:', error.message)
  process.exitCode = 1
}
