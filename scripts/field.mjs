// Run against clean, local clones only. Never invoke a target's package manager or tests.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve, join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cpus } from 'node:os'
import { scan, report, VERSION } from '../dist/index.js'

const targets = {
  zod: 'colinhacks/zod',
  core: 'vuejs/core',
  vite: 'vitejs/vite',
  express: 'expressjs/express',
  flask: 'pallets/flask',
  gin: 'gin-gonic/gin',
  axum: 'tokio-rs/axum',
  axios: 'axios/axios',
  requests: 'psf/requests',
  'redux-toolkit': 'reduxjs/redux-toolkit',
  mitt: 'developit/mitt',
  nanoid: 'ai/nanoid',
  uuid: 'google/uuid',
  'more-itertools': 'more-itertools/more-itertools',
}
const deep = process.argv.slice(2).includes('--deep')
const [folder, out, count, ...subset] = process.argv.slice(2).filter((s) => s !== '--deep')
if (folder === '--child') {
  const analysis = await scan(out, { deep })
  const { summary, findings, warnings, elapsedMs, fingerprint } = report(analysis)
  const digest = createHash('sha256')
    .update(JSON.stringify([summary, findings, warnings]))
    .digest('hex')
  const { user, system } = process.cpuUsage()
  console.log(
    JSON.stringify({
      digest,
      summary,
      elapsedMs,
      warnings,
      nodeCpuMs: Math.round((user + system) / 1000),
      peakKiB: process.resourceUsage().maxRSS,
      fingerprint,
      examples: findings.slice(0, 6).map((f) => [f.rule, f.path, f.line]),
      eligible: findings.filter((f) => f.risk === 'safe').map((f) => [f.id, f.rule, f.path, f.line, f.name]),
    }),
  )
} else {
  if (!folder || !out)
    throw new Error(
      'Usage: node scripts/field.mjs <checkouts directory> <results.json> [runs] [checkout names...]',
    )
  const runs = Number(count ?? 3)
  if (!Number.isInteger(runs) || runs < 1 || runs > 25) throw new Error('Expected 1 to 25 runs')
  const file = resolve(out)
  const data = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : {
        shrink: VERSION,
        ...(deep ? { deep: true } : {}),
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        processor: cpus()[0]?.model,
        started: new Date().toISOString(),
        workloads: [],
      }
  if (!!data.deep !== deep) throw new Error('Choose a new results file when changing --deep.')
  const projects = subset.length ? subset : Object.keys(targets)
  const git = (path, ...args) =>
    execFileSync('git', ['--no-optional-locks', '-C', path, ...args], { encoding: 'utf8' }).trim()
  for (let i = 0; i < runs; i++)
    for (const name of projects) {
      if (!Object.hasOwn(targets, name)) throw new Error('Unknown project ' + name)
      const dir = resolve(folder, name)
      if (!existsSync(join(dir, '.git'))) throw new Error('Missing Git checkout ' + dir)
      const revision = git(dir, 'rev-parse', 'HEAD')
      const project = targets[name]
      if (
        !git(dir, 'remote', 'get-url', 'origin')
          .toLowerCase()
          .replace(/\.git$/, '')
          .endsWith('github.com/' + project.toLowerCase())
      )
        throw new Error('Unexpected origin for ' + name)
      if (git(dir, 'status', '--porcelain')) throw new Error('Use an unmodified checkout for ' + name)
      let record = data.workloads.find((w) => w.project === project)
      if (!record) {
        record = { project, revision, samples: [] }
        data.workloads.push(record)
      }
      if (record.revision !== revision) throw new Error('Revision changed on ' + name)
      if (record.samples.length > i) continue
      const start = performance.now()
      const run = spawnSync(
        process.execPath,
        [fileURLToPath(import.meta.url), '--child', dir, ...(deep ? ['--deep'] : [])],
        {
          timeout: 300000,
          maxBuffer: 16 * 1024 * 1024,
          encoding: 'utf8',
          windowsHide: true,
        },
      )
      const wallMs = Math.round(performance.now() - start)
      if (run.error || run.status !== 0) throw new Error(project + ' · ' + (run.error?.message ?? run.stderr))
      const { digest, summary, elapsedMs, warnings, peakKiB, nodeCpuMs, fingerprint, examples, eligible } =
        JSON.parse(run.stdout)
      if (record.digest && record.digest !== digest) throw new Error('Non-repeatable scan: ' + project)
      if (record.fingerprint && record.fingerprint !== fingerprint)
        throw new Error('Inputs changed: ' + project)
      if (git(dir, 'status', '--porcelain')) throw new Error('Checkout changed: ' + project)
      Object.assign(record, { digest, summary, warnings, examples, eligible, fingerprint })
      record.samples.push({ wallMs, elapsedMs, peakKiB, nodeCpuMs })
      data.updated = new Date().toISOString()
      writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
      console.log(
        basename(dir),
        i + 1,
        summary.files + ' files',
        wallMs + ' ms',
        summary.eligible + ' ready',
        summary.review + ' review',
        warnings.length + ' warnings',
      )
    }
}
