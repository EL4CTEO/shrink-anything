#!/usr/bin/env node
// Replay asset verification with a separate decoder and tokenizer. The
// checkout is read-only. Only a fresh temporary copy receives cut and undo.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { crc32 } from 'node:zlib'
import { Resvg } from '@resvg/resvg-js'
import { createScanner } from 'jsonc-parser'

const digest = (value) => hash('sha256', value)
const root = dirname(import.meta.dirname)

function png(bytes) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  const metadata = [bytes.subarray(0, 8)]
  for (let i = 8; i < bytes.length;) {
    const end = i + bytes.readUInt32BE(i) + 12
    assert(end <= bytes.length)
    assert.equal(crc32(bytes.subarray(i + 4, end - 4)), bytes.readUInt32BE(end - 4))
    if (bytes.toString('latin1', i + 4, i + 8) !== 'IDAT') metadata.push(bytes.subarray(i, end))
    i = end
  }
  const w = bytes.readUInt32BE(16),
    h = bytes.readUInt32BE(20)
  assert(w > 0 && h > 0 && w * h <= 16777216)
  const dimensions = `width="${w}" height="${h}"`
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${dimensions}><image ${dimensions} xlink:href="data:image/png;base64,${bytes.toString('base64')}"/></svg>`
  const pixels = new Resvg(svg, { font: { loadSystemFonts: false } }).render().pixels
  assert.equal(pixels.length, w * h * 4)
  // An empty render could also mean the independent decoder rejected the image.
  assert(
    pixels.some((byte) => byte !== 0),
    'Empty PNG render',
  )
  return [digest(Buffer.concat(metadata)), digest(pixels)]
}

function json(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  JSON.parse(text.replace(/^\uFEFF/, ''))
  const scanner = createScanner(text, true)
  const tokens = []
  while (scanner.getPosition() < text.length) {
    scanner.scan()
    tokens.push(text.slice(scanner.getTokenOffset(), scanner.getPosition()))
  }
  return [text.startsWith('\uFEFF'), digest(tokens.join(''))]
}

// Keep the comparison manifest outside both the project and its trial copies.
function inspect(dir, path) {
  assert(path.split('/').every((part) => part && part !== '.' && part !== '..' && !/[\\:]/.test(part)))
  const full = join(dir, path)
  const info = lstatSync(full)
  assert(info.isFile() && info.size <= 8 * 1024 * 1024 && realpathSync.native(full) === full)
  const bytes = readFileSync(full)
  return {
    path,
    bytes: bytes.length,
    hash: digest(bytes),
    content: /\.png$/i.test(path) ? png(bytes) : json(bytes),
  }
}

function check(dir, original) {
  const current = original.map(({ path, content }) => {
    const file = inspect(dir, path)
    assert.deepEqual(file.content, content, path)
    return file
  })
  const bytes = current.reduce((sum, file) => sum + file.bytes, 0)
  return {
    bytes,
    contentDigest: digest(JSON.stringify(current.map((f) => [f.path, f.content]))),
    rawDigest: digest(JSON.stringify(current.map((f) => [f.path, f.hash]))),
  }
}

function tree(dir) {
  const items = []
  function visit(base) {
    for (const entry of readdirSync(join(dir, base), { withFileTypes: true })) {
      if (
        /^(?:\.git|\.shrink|node_modules|\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|id_rsa|id_ed25519|.*\.(?:pem|pfx|key|keystore))$/i.test(
          entry.name,
        )
      )
        continue
      const path = base + entry.name
      assert(!/[\\:]/.test(entry.name), 'Expected portable paths')
      if (entry.isDirectory()) visit(path + '/')
      else {
        assert(entry.isFile(), 'Links and special files are unsupported')
        items.push([path, digest(readFileSync(join(dir, path)))])
      }
    }
  }
  visit('')
  return items.sort((a, b) => (a[0] < b[0] ? -1 : 1))
}

function replay(source, temp) {
  const dir = join(temp, 'copy')
  const initial = tree(source)
  for (const [path] of initial) {
    const target = join(dir, path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(source, path), target, constants.COPYFILE_EXCL)
  }
  const cli = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [join(root, 'dist', 'cli.js'), '-C', dir, '--json', ...args], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 300000,
        maxBuffer: 16 * 1024 * 1024,
      }),
    )
  const scope = ['--assets', '--only', 'asset']
  const scan = cli(...scope, 'scan')
  const targets = scan.findings.filter(
    (f) => f.risk === 'safe' && ['assets.png', 'assets.json'].includes(f.rule),
  )
  assert(targets.length > 0, 'Expected at least one asset optimization')
  const paths = targets.map((f) => f.path).sort()
  const original = paths.map((path) => inspect(dir, path))
  const manifest = join(temp, 'original.json')
  writeFileSync(manifest, JSON.stringify(original), { flag: 'wx' })
  const ids = targets.map((f) => f.id)
  const savedBytes = targets.reduce((sum, f) => sum + f.bytes, 0)
  const run = (command) => {
    const result = cli(
      ...scope,
      '--id',
      ids.join(','),
      '--max-runs',
      '1',
      command,
      '--expect',
      scan.fingerprint,
      '--',
      process.execPath,
      import.meta.filename,
      '--check',
      manifest,
    )
    assert.deepEqual(result.accepted, ids)
    assert.equal(result.bytes, savedBytes)
    assert.equal(result.applied, command === 'cut')
    assert.equal(result.trials.length, 1)
    const evidence = [result.baseline, result.trials[0].check].map((row) => {
      assert(row.ok && row.code === 0)
      assert.equal(row.tests, ids.length)
      return JSON.parse(row.output.split('\n')[0])
    })
    return { evidence, session: result.session }
  }

  const verify = run('verify')
  assert.deepEqual(tree(dir), initial)
  const cut = run('cut')
  assert.deepEqual(cut.evidence, verify.evidence)
  const [before, after] = cut.evidence
  assert.equal(before.bytes - after.bytes, savedBytes)
  assert.equal(before.contentDigest, after.contentDigest)
  assert.deepEqual(check(dir, original), after)

  const current = tree(dir)
  const changes = []
  assert.equal(initial.length, current.length)
  for (const [i, [path, sha]] of initial.entries()) {
    assert.equal(current[i][0], path)
    if (current[i][1] !== sha) changes.push([path, sha, current[i][1]])
  }
  assert.deepEqual(
    changes.map((item) => item[0]),
    paths,
  )
  const { restored } = cli('undo', '--session', cut.session.id)
  assert.deepEqual(restored.paths.toSorted(), paths)
  const final = tree(dir)
  assert.deepEqual(final, initial)
  assert.deepEqual(check(dir, original), before)
  assert.deepEqual(tree(source), initial)
  const png = targets.filter((f) => f.rule === 'assets.png').length
  return {
    version: scan.version,
    png,
    json: ids.length - png,
    accepted: ids.length,
    savedBytes,
    before,
    after,
    changeDigest: digest(JSON.stringify(changes)),
    copiedFiles: initial.length,
    beforeTree: digest(JSON.stringify(initial)),
    restoredTree: digest(JSON.stringify(final)),
  }
}

function main() {
  const [input, option] = process.argv.slice(2)
  if (input === '--check' && option) {
    const original = JSON.parse(readFileSync(option, 'utf8'))
    console.log(JSON.stringify(check(realpathSync.native('.'), original)))
    console.log(original.length + ' passed asset comparisons')
    return
  }
  if (!input || option || input === '--help') {
    console.log('Usage: node scripts/asset-check.mjs <trusted-clean-checkout>')
    return
  }
  const source = realpathSync.native(input)
  const scratch = realpathSync.native(tmpdir())
  const rel = relative(source, scratch)
  assert(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep), 'Keep temp outside the checkout')
  const temp = mkdtempSync(join(scratch, 'shrink-assets-'))
  try {
    console.log(JSON.stringify(replay(source, temp), null, 2))
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 4 })
  }
}
main()
