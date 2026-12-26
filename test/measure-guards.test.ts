import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { discover } from '../src/discover.js'
import type { Finding } from '../src/model.js'
import { verify } from '../src/verify/index.js'

const options = {
  argv: [process.execPath, 'build.cjs'],
  timeoutMs: 10_000,
  maxRuns: 6,
  measure: './dist/output/',
  minSaved: 1,
  minGzipSaved: 0,
}

async function project(body: string) {
  const root = mkdtempSync(join(tmpdir(), 'shrink-output-'))
  onTestFinished(() => rmSync(root, { force: true, recursive: true, maxRetries: 4 }))
  mkdirSync(join(root, 'dist'))
  writeFileSync(join(root, 'dist/output'), 'stale')
  writeFileSync(join(root, 'dist/other.txt'), 'neighbor')
  for (const id of ['a', 'b', 'c']) writeFileSync(join(root, id + '.txt'), id)
  writeFileSync(
    join(root, 'build.cjs'),
    `
    const fs = require('node:fs')
    const assert = require('node:assert/strict')
    const path = 'dist/output'
    assert(!fs.existsSync(path))
    assert.equal(fs.readFileSync('dist/other.txt', 'utf8'), 'neighbor')
    const removed = id => !fs.existsSync(id + '.txt')
    ${body}
  `,
  )
  return discover(root)
}

function cut(id: string): Finding {
  const path = id + '.txt'
  return {
    id,
    path,
    title: 'remove ' + id,
    rule: 'test.remove',
    risk: 'safe',
    kind: 'file',
    line: 1,
    bytes: 1,
    evidence: [],
    edits: [{ path, delete: true }],
  }
}

test('a smaller directory cannot replace a measured file even when both pass the command', async () => {
  const input = await project(`
    if (removed('a')) {
      fs.mkdirSync(path)
      fs.writeFileSync(path + '/tiny', 'x')
    } else fs.writeFileSync(path, 'x'.repeat(500))
  `)
  const result = await verify(input, [cut('a')], options)
  expect(result.baseline.ok).toBe(true)
  expect(result.trials[0].check.reason).toMatch(/file and a directory/)
  expect(result.accepted).toEqual([])
  expect(result.measurement?.saved).toBeUndefined()
  expect(readFileSync(join(input.root, 'dist/output'), 'utf8')).toBe('stale')
})

test('savings stay tied to the accepted combination after a later gzip failure', async () => {
  const input = await project(`
    const body = removed('b') ? 'x'.repeat(1001)
      : removed('c') ? 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
      : 'x'.repeat(removed('a') ? 500 : 1000)
    fs.writeFileSync(path, body)
  `)
  const result = await verify(input, ['a', 'b', 'c'].map(cut), options)
  expect(result.accepted).toEqual(['a'])
  expect(result.rejected).toEqual(['b', 'c'])
  const last = result.trials.at(-1)!
  expect(last.ids).toEqual(['a', 'c'])
  expect(last.check.reason).toMatch(/gzip/)
  expect(last.check.build?.bytes).toBe(52)
  const accepted = result.trials.find(({ check }) => check.ok)!
  expect(result.measurement?.after).toEqual(accepted.check.build)
  expect(result.measurement?.saved?.bytes).toBe(500)
})
