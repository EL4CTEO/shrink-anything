// Compare two trusted builds with identical discovery, ranking and non-TS
// analyzers. The field checkouts are input data only. No target code runs.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { cpus, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const script = fileURLToPath(import.meta.url)
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const hash = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const url = (file) => pathToFileURL(file).href
const ms = (cpu) => Math.round((cpu.user + cpu.system) / 1000)
const pins = read(new URL('../docs/evidence/field.json', import.meta.url)).workloads.filter((w) =>
  ['vuejs/core', 'reduxjs/redux-toolkit', 'colinhacks/zod'].includes(w.project),
)
assert.equal(pins.length, 3)

// Probe separately so timing collection and instrumentation cost cannot
// account for a speedup. TypeScript emits one JSON file per compiler client.
async function probe(entry, counters) {
  const dir = mkdtempSync(join(tmpdir(), 'shrink-semantic-'))
  process.env.TS_API_TIMING_DIR = dir
  const { Checker } = await import(url(createRequire(entry).resolve('typescript/async')))
  for (const name of ['getSymbolAtLocation', 'getShorthandAssignmentValueSymbol']) {
    const original = Checker.prototype[name]
    const stat = (counters[name] = { calls: 0, locations: 0 })
    Checker.prototype[name] = function (arg) {
      stat.calls++
      stat.locations += Array.isArray(arg) ? arg.length : 1
      return original.call(this, arg)
    }
  }
  return () => {
    const dumps = readdirSync(dir)
    assert.equal(dumps.length, 1)
    const file = join(dir, dumps[0])
    const { timing } = read(file)
    assert(timing.enabled)
    const { requestCount, bytesSent, bytesReceived, sourceFilesFetched, nodesFetched, nodesMaterialized } =
      timing.totals
    Object.assign(counters, {
      requestCount,
      bytesSent,
      bytesReceived,
      sourceFilesFetched,
      nodesFetched,
      nodesMaterialized,
    })
    unlinkSync(file)
    rmdirSync(dir)
  }
}

async function measure(dir, base, variant, mode) {
  const engine = url(join(base, 'engine.js'))
  const entry = join(variant, 'semantic/index.js')
  let redirects = 0
  registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL !== engine || specifier !== './semantic/index.js') return next(specifier, context)
      redirects++
      return { url: url(entry), shortCircuit: true }
    },
  })
  delete process.env.TS_API_TIMING_DIR
  const counters = {}
  const finish = mode === 'probe' ? await probe(entry, counters) : undefined
  const { scan, VERSION } = await import(engine)
  assert.equal(VERSION, '1.0.0')
  const warm = mode === 'probe' ? 0 : Number(mode)
  const samples = []
  let digest, detail
  for (let i = 0; i <= warm; i++) {
    const cpu = process.cpuUsage()
    let start, stageCpu, semanticMs, semanticCpuMs
    const progress = (message) => {
      if (message === 'Tracing JavaScript and TypeScript symbols') {
        start = performance.now()
        stageCpu = process.cpuUsage()
      } else if (start !== undefined && semanticMs === undefined) {
        semanticMs = Math.round(performance.now() - start)
        semanticCpuMs = ms(process.cpuUsage(stageCpu))
      }
    }
    const { elapsedMs, project, summary, findings, fingerprint, cached } = await scan(dir, {
      only: ['code'],
      cache: false,
      progress,
    })
    const nodeCpuMs = ms(process.cpuUsage(cpu))
    const peakKiB = process.resourceUsage().maxRSS
    assert(!cached && semanticMs !== undefined && redirects > 0)
    if (!warm || i > 0) samples.push({ elapsedMs, semanticMs, nodeCpuMs, semanticCpuMs, peakKiB })
    const protectedPaths = project.files.filter((f) => f.protected).map((f) => f.path)
    const warnings = project.warnings
    const current = hash([fingerprint, protectedPaths, warnings, summary, findings])
    digest ??= current
    assert.equal(current, digest)
    if (finish) detail = { fingerprint, protectedPaths, warnings, summary, findings, counters }
  }
  finish?.()
  console.log(JSON.stringify({ samples, digest, detail }))
}

function run(dir, base, variant, mode) {
  const start = performance.now()
  const result = spawnSync(process.execPath, [script, '--child', dir, base, variant, mode], {
    timeout: mode === 'probe' ? 180_000 : 180_000 * (1 + Number(mode)),
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  const wallMs = Math.round(performance.now() - start)
  if (result.error || result.status !== 0) throw result.error ?? new Error(result.stderr)
  const parsed = JSON.parse(result.stdout)
  if (mode === '0') parsed.samples[0].wallMs = wallMs
  return parsed
}

function build(dist) {
  const folder = join(dist, 'semantic')
  const files = readdirSync(folder)
    .filter((name) => name.endsWith('.js'))
    .sort()
  return {
    typescript: read(createRequire(join(dist, 'semantic/compiler.js')).resolve('typescript/package.json'))
      .version,
    semanticHash: hash(
      files.map((name) => [name, readFileSync(join(folder, name), 'utf8').replaceAll('\r\n', '\n')]),
    ),
  }
}

function benchmark(folder, oldDist, out, pairs = '6', warm = '5', newDist = 'dist') {
  if (!out)
    throw new Error(
      'Usage: node scripts/semantic-bench.mjs <checkouts> <v1.0.0-dist> <results.json> [pairs] [warm] [candidate-dist]',
    )
  for (const count of [pairs, warm]) assert(/^(?:[1-9]|1\d|20)$/.test(count), 'Expected 1 to 20 runs')
  const builds = { before: resolve(oldDist), after: resolve(newDist) }
  const data = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    processor: cpus()[0]?.model,
    host: '1.0.0',
    before: build(builds.before),
    after: { version: read(new URL('../package.json', import.meta.url)).version, ...build(builds.after) },
    only: ['code'],
    cache: false,
    started: new Date(),
    workloads: [],
  }
  const setup = fileURLToPath(new URL('./field-setup.mjs', import.meta.url))
  const safe = (items) => items.filter((item) => item.risk === 'safe')
  const delta = (a, b) =>
    a
      .filter((f) => !b.some((g) => hash(f) === hash(g)))
      .map(({ id, path, line, rule, name }) => ({ id, path, line, rule, name }))
  for (const [index, { project, revision }] of pins.entries()) {
    const name = project.split('/')[1]
    const dir = resolve(folder, name)
    const clean = () => {
      const verified = execFileSync(process.execPath, [setup, '--check', resolve(folder), name], {
        encoding: 'utf8',
        windowsHide: true,
      })
      assert(verified.includes(revision), 'Expected a clean checkout at ' + revision)
    }
    clean()
    const before = run(dir, builds.before, builds.before, 'probe')
    const after = run(dir, builds.before, builds.after, 'probe')
    const a = before.detail,
      b = after.detail
    for (const key of ['fingerprint', 'warnings', 'protectedPaths']) assert.deepEqual(a[key], b[key])
    assert.deepEqual(safe(a.findings), safe(b.findings))
    const series = ({ digest, detail }) => ({
      digest,
      review: detail.summary.review,
      counters: detail.counters,
      cold: [],
      warm: [],
    })
    const record = {
      project,
      revision,
      files: a.summary.files,
      protected: a.summary.protected,
      protectedDigest: hash(a.protectedPaths),
      fingerprint: a.fingerprint,
      warnings: a.warnings,
      eligible: a.summary.eligible,
      estimatedBytes: a.summary.estimatedBytes,
      safeDigest: hash(safe(a.findings)),
      removedReview: delta(a.findings, b.findings),
      addedReview: delta(b.findings, a.findings),
      before: series(before),
      after: series(after),
    }
    for (let i = 0; i <= Number(pairs); i++) {
      const cold = i < Number(pairs)
      for (const variant of (i + index) % 2 ? ['after', 'before'] : ['before', 'after']) {
        const { digest, samples } = run(dir, builds.before, builds[variant], cold ? '0' : warm)
        assert.equal(digest, record[variant].digest, 'Inputs, warnings or findings changed')
        record[variant][cold ? 'cold' : 'warm'].push(...samples)
        console.log(
          project,
          cold ? 'cold ' + (i + 1) : 'warm',
          variant,
          samples.map((s) => s.elapsedMs).join(', '),
          'ms',
        )
      }
    }
    clean()
    data.workloads.push(record)
  }
  writeFileSync(out, JSON.stringify({ ...data, finished: new Date() }, null, 2) + '\n')
}

if (process.argv[2] === '--child') await measure(...process.argv.slice(3))
else benchmark(...process.argv.slice(2))
