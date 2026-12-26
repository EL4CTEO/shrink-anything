import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { optimizePng } from '../src/assets/index.js'
import { since } from '../src/revision.js'

function commit(files: Record<string, Buffer | string>) {
  const root = mkdtempSync(join(tmpdir(), 'shrink asset history '))
  onTestFinished(() => rmSync(root, { force: true, recursive: true, maxRetries: 4 }))
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.autocrlf=false',
        '-c',
        'gc.auto=0',
        ...args,
      ],
      {
        windowsHide: true,
        cwd: root,
        stdio: 'pipe',
        timeout: 15_000,
        env: {
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_ALLOW_PROTOCOL: '',
        },
      },
    )
  git('init', '-q', '--template=', '-b', 'main')
  for (const [name, data] of Object.entries(files)) writeFileSync(join(root, name), data)
  git('add', '-f', '--', '.')
  git('commit', '-qm', 'Fixture')
  return root
}

test('compares bytes from the commit and the working tree for the same PNG path', async () => {
  // Two grayscale PNGs with stored deflate blocks.
  const small = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAAAAACMmsGiAAAAH0lEQVR4AQEUAOv/AAAAAAAAAAAAAAAAAAAAAAAAAAAAFAABDyMxogAAAABJRU5ErkJggg==',
    'base64',
  )
  const large = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAAAAADhZOFXAAAAU0lEQVR4AQFIALf/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEgAAR71yboAAAAASUVORK5CYII=',
    'base64',
  )
  const path = 'hero.png'
  const root = commit({ [path]: small, 'index.html': '<img src="hero.png">' })
  writeFileSync(join(root, path), large)
  const result = await since(root, 'HEAD', { assets: true, only: ['asset'] })
  expect(result).toMatchObject({
    added: [],
    resolved: [],
    unchanged: 0,
    changed: [
      {
        before: { path, rule: 'assets.png', bytes: small.length - optimizePng(small)!.length },
        after: { path, rule: 'assets.png', bytes: large.length - optimizePng(large)!.length },
      },
    ],
  })
  expect(JSON.stringify(result)).not.toMatch(/iVBOR|binary|edits/)
  expect(readFileSync(join(root, path))).toEqual(large)
})

test.each(['sha384', 'sha512'])(
  'retains %s references for historical binary media during a duplicate-only scan',
  async (algorithm) => {
    const body = Buffer.from([0xff, 0xd8, 0, 0, 0xff, 0xd9])
    const root = commit({
      'index.html': '<p data-value="' + algorithm + '-' + hash(algorithm, body, 'base64') + '"></p>',
      'a.jpg': body,
      'b.jpg': body,
    })
    writeFileSync(join(root, 'index.html'), '<p/>')
    const result = await since(root, 'HEAD', { only: ['duplicate'] })
    expect(result).toMatchObject({
      added: [],
      resolved: [],
      unchanged: 0,
      changed: [
        {
          before: {
            path: 'b.jpg',
            risk: 'review',
            evidence: expect.arrayContaining([expect.stringMatching(/integrity protection/i)]),
          },
          after: { path: 'b.jpg', risk: 'safe' },
        },
      ],
    })
  },
)
