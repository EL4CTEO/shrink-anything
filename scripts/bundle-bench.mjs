// An opt-in benchmark of the built CLI on trusted, pinned package sources.
// No install, lifecycle scripts, external services or publication. See docs/bundle.md.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, hash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const consumers = {
  perplexity: [
    '5.0.45',
    'perplexity-language-model-options.ts',
    'perplexityLanguageModelOptions',
    { tools: [{ type: 'web_search', max_results: 1 }] },
    { tools: [{ type: 'oops' }] },
  ],
  xai: [
    '5.0.60',
    'xai-image-model-options.ts',
    'xaiImageModelOptions',
    { quality: 'medium' },
    { quality: 'oops' },
  ],
  'openai-compatible': [
    '3.0.103',
    'chat/openai-compatible-chat-language-model-options.ts',
    'openaiCompatibleLanguageModelChatOptions',
    { reasoningEffort: null },
    { strictJsonSchema: 'abc' },
  ],
  fireworks: [
    '3.0.107',
    'fireworks-chat-options.ts',
    'fireworksLanguageModelOptions',
    { serviceTier: 'priority' },
    { thinking: { budgetTokens: 10 } },
  ],
}
const cases = [...Object.keys(consumers), 'menu', 'shrink']
const cli = resolve(import.meta.dirname, '../dist/cli.js')
const [action, ...args] = process.argv.slice(2)
const read = (file) => readFileSync(file, 'utf8')
const json = (file) => JSON.parse(read(file))
const load = async (path) => import(pathToFileURL(resolve(path)).href)

async function buildAndCheck(key, toolRoot, expected) {
  const require = createRequire(join(toolRoot, 'package.json'))
  const { build, version } = require('esbuild')
  const browser = key === 'menu'
  assert.equal(version, browser ? '0.21.5' : '0.28.2')
  const bundle = async (entry, outfile) => {
    const buildResult = await build({
      entryPoints: [entry],
      outfile,
      format: 'esm',
      platform: browser ? 'browser' : 'node',
      external: browser ? ['react'] : [],
      minify: true,
      metafile: true,
      bundle: true,
      charset: 'utf8',
      logLevel: 'silent',
    })
    return Object.keys(Object.values(buildResult.metafile.outputs)[0].inputs)
  }
  const input = browser ? 'menu-links.js' : key === 'shrink' ? 'src/transaction/index.ts' : 'src/index.ts'
  const out = 'dist/index.mjs'
  const inputs = await bundle(input, out)
  const checks = []
  if (browser) {
    const { createElement } = require('react')
    const { renderToStaticMarkup } = require('react-dom/server')
    const { MenuLinks } = await load(out)
    assert.equal(MenuLinks.length, 5)
    for (const { icon, ...entry } of MenuLinks) {
      assert.ok(icon)
      const svg = renderToStaticMarkup(createElement(icon, { size: 31, 'aria-label': 'test' }))
      assert.match(svg, /^<svg/)
      checks.push({ ...entry, svg })
    }
  } else if (key === 'shrink') {
    const app = await load(out)
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shrink-bundle-undo-')))
    try {
      const path = join(root, 'item.js')
      writeFileSync(path, 'old')
      assert.deepEqual(await app.history(root), [])
      checks.push('empty history')
      const session = await app.commit(
        root,
        [{ path: 'item.js', hash: hash('sha256', 'old'), after: Buffer.from('new') }],
        'demo',
      )
      assert.equal(read(path), 'new')
      checks.push('commit')
      assert.deepEqual(await app.history(root), [session])
      checks.push('history')
      await assert.rejects(app.undo(root, 'wrong'), /Undo conflict/)
      checks.push('conflict')
      assert.deepEqual(await app.undo(root, session.id), session)
      checks.push('undo')
      assert.equal(read(path), 'old')
      checks.push('restored bytes')
      assert.deepEqual(await app.history(root), [])
      checks.push('clean history')
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    }
  } else {
    const [version, file, exp, valid, invalid] = consumers[key]
    assert.equal(json('package.json').version, version)
    // The full entry is measured. A separate public schema module exercises
    // both valid and invalid data without making a provider request.
    const extra = '.cache/schema.mjs'
    await bundle('src/' + file, extra)
    const schema = (await load(extra))[exp]
    for (const sample of [valid, invalid, {}, null, [], { note: 'x' }]) {
      const res = typeof schema === 'function' ? await schema().validate(sample) : schema.safeParse(sample)
      checks.push([res.success, res.value ?? res.data ?? res.error?.issues ?? res.error?.message])
    }
    assert.equal(checks[0][0], true)
    assert.equal(checks[1][0], false)
  }
  const signature = hash('sha256', JSON.stringify(checks), 'hex')
  if (expected) assert.equal(signature, expected)
  const evidence = {
    signature,
    esbuild: version,
    inputs: inputs.length,
    locales: inputs.filter((x) => x.replaceAll('\\', '/').includes('/locales/')).length,
  }
  console.log(JSON.stringify(evidence))
  console.log('Tests: ' + checks.length + ' passed')
}

function run(key, root, toolRoot) {
  const scratch = mkdtempSync(join(tmpdir(), 'shrink-original-'))
  let expected
  try {
    cpSync(root, scratch, {
      recursive: true,
      filter: (f) => !['.git', '.shrink', 'dist'].includes(basename(f)) || f.includes('node_modules'),
    })
    const initial = execFileSync(process.execPath, [import.meta.filename, '--check', key, toolRoot], {
      cwd: scratch,
      encoding: 'utf8',
      timeout: 90000,
    })
    expected = JSON.parse(initial.split('\n')[0]).signature
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
  const out = realpathSync.native(mkdtempSync(join(tmpdir(), 'shrink-proof-')))
  const file = join(out, 'verified.patch')
  try {
    const args = [
      '-C',
      root,
      'bundle',
      'dist',
      '--patch',
      file,
      '--json',
      '--',
      process.execPath,
      import.meta.filename,
      '--check',
      key,
      toolRoot,
      expected,
    ]
    let text
    try {
      text = execFileSync(process.execPath, [cli, ...args], {
        encoding: 'utf8',
        timeout: 300000,
        maxBuffer: 4 * 1024 * 1024,
      })
    } catch (error) {
      if (!error.stdout) throw error
      text = error.stdout
    }
    const result = JSON.parse(text)
    assert.ok(!result.error, result.error)
    const {
      verification,
      confirmation,
      measurement,
      status,
      candidates,
      skipped,
      sourceDeltaBytes,
      changedFiles,
    } = result
    const { baseline, trials } = verification
    assert.ok(baseline.ok, JSON.stringify(baseline))
    const sample = trials.find((x) => x.check.ok)?.check ?? trials.at(-1)?.check
    assert.ok(sample?.build, JSON.stringify({ skipped, candidates, trials }))
    assert.equal(existsSync(file), status === 'verified')
    if (status === 'verified') {
      assert.deepEqual(measurement, confirmation.measurement)
      execFileSync('git', ['apply', '--check', file], { cwd: root })
    }
    const proof = (check) =>
      JSON.parse(check.output.split(/\r?\n/).find((x) => x.startsWith('{"signature":')))
    return {
      project: key,
      version:
        consumers[key]?.[0] ?? (key === 'menu' ? '9a1fe86062195e9a0bf887ec5ce53f7233a9b4e9' : 'v1.0.0'),
      status,
      changedFiles,
      sourceDeltaBytes,
      skipped: skipped.length,
      rawVerified: measurement?.saved.bytes,
      gzipVerified: measurement?.saved.gzipBytes,
      runs: confirmation ? 4 : 2,
      checks: sample.tests,
      reason: sample.reason,
      before: { ...baseline.build, ...proof(baseline) },
      trial: { ...sample.build, ...proof(sample) },
      ...(existsSync(file)
        ? { patchSha256: createHash('sha256').update(readFileSync(file)).digest('hex') }
        : {}),
    }
  } finally {
    rmSync(out, { force: true, recursive: true, maxRetries: 3 })
  }
}

if (action === '--check') {
  await buildAndCheck(...args)
} else if (action === '--run') {
  const [base, toolDir, menuDir, output, ...subset] = args
  if (!output)
    throw Error('Supply cases directory, npm tool directory, menu tools directory and a new JSON path.')
  const reports = []
  for (const key of subset.length ? subset : cases) {
    assert.ok(cases.includes(key))
    const r = run(key, resolve(base, key), resolve(key === 'menu' ? menuDir : toolDir))
    reports.push(r)
    console.log(
      key,
      r.status,
      r.before.bytes,
      '→',
      r.trial.bytes,
      'gzip',
      r.before.gzipBytes,
      '→',
      r.trial.gzipBytes,
      r.checks + ' checks',
    )
  }
  writeFileSync(
    output,
    JSON.stringify({ node: process.version, platform: process.platform, reports }, null, 2) + '\n',
    { flag: 'wx' },
  )
} else throw new Error('See docs/bundle.md for --run usage.')
