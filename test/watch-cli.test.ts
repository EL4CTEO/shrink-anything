import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, test } from 'vitest'

test('watch emits scoped JSON Lines with public findings when a consumer changes', async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), 'shrink stream '))
  const root = fixture.path
  mkdirSync(join(root, 'assets'))
  writeFileSync(join(root, 'assets', 'unused.svg'), '<svg id="private-content"/>')
  const consumer = join(root, 'page.html')
  writeFileSync(consumer, '<article></article>')
  const child = spawn(
    process.execPath,
    [
      join(import.meta.dirname, '../dist/cli.js'),
      'watch',
      '--dir',
      root,
      '--debounce',
      '90',
      '--json',
      '--only',
      'asset',
      '--exclude',
      'page.html',
    ],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const done = once(child, 'exit')
  let diagnostic = ''
  child.stderr.setEncoding('utf8').on('data', (s) => {
    diagnostic += s
  })
  const rows = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const lines = rows[Symbol.asyncIterator]()
  const timeout = setTimeout(() => child.kill(), 45_000)
  try {
    async function read() {
      const row = await lines.next()
      if (row.done) throw Error('Watch stopped without a report. ' + diagnostic)
      const frame = JSON.parse(row.value)
      expect(row.value).not.toContain('private-content')
      expect(frame).not.toHaveProperty('project')
      return frame
    }
    const first = await read()
    expect(first).toMatchObject({
      initial: true,
      added: 1,
      resolved: 0,
      unchanged: 0,
      summary: { eligible: 1 },
      findings: [{ path: 'assets/unused.svg' }],
    })
    expect(first.findings[0]).not.toHaveProperty('edits')
    writeFileSync(consumer, '<img src="assets/unused.svg">')
    const second = await read()
    expect(second).toMatchObject({ initial: false, added: 0, resolved: 1, unchanged: 0, findings: [] })
    expect(second.fingerprint).not.toBe(first.fingerprint)
    expect(diagnostic).toBe('')
  } finally {
    clearTimeout(timeout)
    rows.close()
    if (child.exitCode === null && !child.killed) child.kill()
    await done
  }
}, 60_000)
