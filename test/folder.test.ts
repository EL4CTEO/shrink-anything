import { realpath } from 'node:fs/promises'
import { join, parse } from 'node:path'
import { expect, it } from 'vitest'
import { chooseFolder } from '../src/ui/folder.js'
import type { Terminal } from '../src/ui/keys.js'
import { home, type Screen } from '../src/ui/view.js'
import { clean, palette } from '../src/display.js'

const screen = { w: 76, h: 23, p: palette(false) }
const enter = { name: 'return' }
const clear = { name: 'u', ctrl: true }
type Stroke = { name: string; str?: string; ctrl?: boolean; more?: string }
async function prompt(keys: Stroke[]) {
  const frames: string[] = []
  let more = ''
  const term = {
    draw: (render: (s: Screen) => string[]) => frames.push(render(screen).join('\n')),
    key: async () => {
      const key = keys.shift()
      if (!key) throw Error('Missing input')
      more = key.more ?? ''
      return key
    },
    takeText: () => more,
  }
  const dir = await chooseFolder(term as unknown as Terminal)
  return { dir, frames }
}
const paste = (v: string) => ({ name: '', str: v[0], more: v.slice(1) })
it('quotes a path as a literal, handles paste and opens the canonical folder', async () => {
  const cwd = process.cwd()
  const { dir, frames } = await prompt([paste('"' + cwd + '"'), enter])
  expect(dir).toBe(await realpath(cwd))
  expect(frames).toHaveLength(2)
  expect(frames[1]).toContain('▌')
})
it('recovers from nonexistent paths, files and filesystem roots without evaluating text', async () => {
  const cwd = process.cwd()
  const { dir, frames } = await prompt([
    paste(join(cwd, 'missing $$ folder !')),
    enter,
    clear,
    paste(join(cwd, 'package.json')),
    enter,
    clear,
    paste(parse(cwd).root),
    enter,
    clear,
    paste('./a'),
    { name: 'backspace' },
    enter,
  ])
  expect(dir).toBe(await realpath(cwd))
  expect(frames.join('\n')).toMatch(/Folder not found/)
  expect(frames.join('\n')).toMatch(/Choose a directory/)
  expect(frames.join('\n')).toMatch(/inside this drive/)
})
it('does not open a folder after cancellation and hides switching for a fixed trusted check', async () => {
  const { dir, frames } = await prompt([paste('C:/a/'.repeat(75) + '⚡👩‍💻'), { name: 'escape' }])
  expect(dir).toBeUndefined()
  expect(frames.every((text) => text.split('\n').every((row) => clean(row) === row))).toBe(true)
  expect(home(screen, 'project', 0, true).join('\n')).toContain('Change folder')
  expect(home(screen, 'project', 0, false).join('\n')).not.toContain('Change folder')
})
