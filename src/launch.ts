// Double-click launcher for the Windows distribution. Never evaluate pasted shell text.
import { realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { stdin, stdout } from 'node:process'
import { clean } from './display.js'
import { interactive, finishTerminal } from './ui/index.js'

async function open() {
  if (!stdin.isTTY || !stdout.isTTY)
    throw new Error('Open a terminal or run shrink-anything.cmd scan -C <folder>.')
  const root = process.argv[2] ? await realpath(resolve(process.argv[2])) : undefined
  if (root && !(await stat(root)).isDirectory()) throw new Error('Choose a project folder.')
  await interactive(root, { argv: [], maxRuns: 20, timeoutMs: 120_000 })
}
try {
  await open()
  await finishTerminal()
} catch (error) {
  console.error(clean(error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
}
