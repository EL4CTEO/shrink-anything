// Compare trusted Shrink builds. The only test command is generated here and
// imports Node builtins. The installed packages in the fixture are data only.
import assert from 'node:assert/strict'
import { createHash, hash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { lstat, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { cpus, tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [old, next, count = '4'] = process.argv.slice(2)
const pairs = Number(count)
assert(
  old && next && Number.isSafeInteger(pairs) && pairs > 0,
  'Usage: node scripts/verification-bench.mjs <1.0 dist> <candidate dist> [pairs]',
)
const project = fileURLToPath(new URL('../', import.meta.url))
const url = (path) => pathToFileURL(path).href
const digest = (file) => hash('sha256', readFileSync(file))
const { discover, secret } = await import(url(resolve(old, 'discover.js')))

// Keep the plan, command runner, output parsing and edit machinery fixed.
async function load(label, dist) {
  const entry = url(resolve(old, 'verify/index.js')) + '?benchmark=' + label
  const workspace = resolve(dist, 'verify/workspace.js')
  let redirects = 0
  const hook = registerHooks({
    resolve(specifier, context, fallback) {
      if (context.parentURL !== entry || specifier !== './workspace.js') return fallback(specifier, context)
      redirects++
      return { url: url(workspace), shortCircuit: true }
    },
  })
  try {
    const { verify } = await import(entry)
    assert.equal(redirects, 1)
    return { verify, ...(await import(url(workspace))), sha256: digest(workspace) }
  } finally {
    hook.deregister()
  }
}
const builds = { before: await load('before', old), after: await load('after', next) }
const dependency = 'node_modules/ignore/package.json'
const check = `import assert from 'node:assert/strict'
import {hash} from 'node:crypto'
import {existsSync, readFileSync, writeFileSync} from 'node:fs'
for (const path of ['node_modules/ignore/package.json', 'packages/legacy/node_modules/ignore/package.json']) {
  assert.equal(hash('sha256', readFileSync(path)), process.argv[2])
  writeFileSync(path, 'modified by check')
}
console.log(JSON.stringify({cwd:process.cwd(), original:existsSync('candidate.txt')}))
`

function fixture(root) {
  for (const dir of [root, join(root, 'packages/legacy')]) {
    mkdirSync(dir, { recursive: true })
    cpSync(join(project, 'node_modules'), join(dir, 'node_modules'), {
      recursive: true,
      verbatimSymlinks: true,
      force: false,
      errorOnExist: true,
      filter: (path) =>
        !['.vite', '.vite-temp', '.git', '.cache', '.shrink'].includes(basename(path)) &&
        !secret.test(basename(path)),
    })
  }
  writeFileSync(join(root, 'candidate.txt'), 'remove')
  writeFileSync(join(root, 'check.mjs'), check)
}

// Compare every path, mode, content hash and internal link target outside
// the timed region. Keep concurrent readers bounded even on a large install.
async function inventory(root) {
  const pending = ['']
  const files = []
  const h = createHash('sha256')
  let directories = 0,
    bytes = 0,
    links = 0
  while (pending.length) {
    const folder = pending.pop()
    const entries = await readdir(join(root, folder), { withFileTypes: true })
    for (const entry of entries) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) {
        directories++
        pending.push(path)
      }
      files.push(path)
    }
  }
  files.sort()
  for (let i = 0; i < files.length; i += 8) {
    const chunk = await Promise.all(
      files.slice(i, i + 8).map(async (path) => {
        const file = join(root, path)
        const st = await lstat(file)
        if (st.isDirectory()) return [path, st.mode]
        if (st.isSymbolicLink()) {
          links++
          return [path, st.mode, relative(root, await realpath(file))]
        }
        assert(st.isFile())
        bytes += st.size
        return [path, st.mode, hash('sha256', await readFile(file))]
      }),
    )
    h.update(JSON.stringify(chunk))
  }
  return { files: files.length - directories - links, directories, links, bytes, sha256: h.digest('hex') }
}

const cut = {
  id: 'remove',
  path: 'candidate.txt',
  risk: 'safe',
  edits: [{ path: 'candidate.txt', delete: true }],
}
const seen = new Set()
async function run(variant, input, expected) {
  const start = performance.now()
  const cpu = process.cpuUsage()
  let split
  const plan = await builds[variant].verify(input, [cut], {
    argv: [process.execPath, 'check.mjs', expected],
    timeoutMs: 15_000,
    maxRuns: 1,
    onProgress(message) {
      if (message.startsWith('Trial ')) split = performance.now()
    },
  })
  const end = performance.now()
  const { user, system } = process.cpuUsage(cpu)
  assert(plan.baseline.ok, JSON.stringify(plan.baseline))
  assert.equal(plan.trials.length, 1)
  const trial = plan.trials[0].check
  assert(trial.ok, JSON.stringify(trial))
  assert.deepEqual(plan.accepted, ['remove'])
  assert.deepEqual([...plan.rejected, ...plan.skipped], [])
  assert(split)
  for (const result of [plan.baseline, trial]) {
    const { cwd, original } = JSON.parse(result.output)
    assert.equal(original, result === plan.baseline)
    assert(!seen.has(cwd) && !existsSync(cwd))
    seen.add(cwd)
  }
  assert.equal(digest(join(input.root, dependency)), expected)
  assert.equal(readFileSync(join(input.root, cut.path), 'utf8'), 'remove')
  return {
    variant,
    wallMs: Math.round(end - start),
    parentCpuMs: Math.round((user + system) / 1000),
    baselineMs: Math.round(split - start),
    trialMs: Math.round(end - split),
    commandsMs: plan.baseline.durationMs + trial.durationMs,
  }
}

const root = mkdtempSync(join(tmpdir(), 'shrink-bench-'))
try {
  fixture(root)
  const input = await discover(root)
  const expected = digest(join(root, dependency))
  const contents = await inventory(input.root)
  for (const [name, build] of Object.entries(builds)) {
    console.error('Checking ' + name + ' copy')
    await build.inCopy(input, undefined, async (cwd) => assert.deepEqual(await inventory(cwd), contents))
  }
  const samples = []
  for (let i = 0; i < pairs; i++) {
    for (const variant of i % 2 ? ['after', 'before'] : ['before', 'after']) {
      const sample = { pair: i + 1, ...(await run(variant, input, expected)) }
      console.error(JSON.stringify(sample))
      samples.push(sample)
    }
  }
  assert.deepEqual(await inventory(input.root), contents)
  console.log(
    JSON.stringify(
      {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpu: cpus()[0]?.model,
        uvThreadPoolSize: process.env.UV_THREADPOOL_SIZE ?? 'default',
        packageLockSha256: digest(join(project, 'package-lock.json')),
        verifierSha256: digest(resolve(old, 'verify/index.js')),
        beforeWorkspaceSha256: builds.before.sha256,
        afterWorkspaceSha256: builds.after.sha256,
        contents,
        verifiedFreshCopies: seen.size,
        samples,
      },
      null,
      2,
    ),
  )
} finally {
  await rm(root, { force: true, recursive: true, maxRetries: 4 })
}
