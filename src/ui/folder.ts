import { realpath, stat } from 'node:fs/promises'
import { parse, resolve } from 'node:path'
import { clean, fit, heading } from '../display.js'
import type { Terminal } from './keys.js'
import { backspace, tail } from './text.js'
import { panel } from './view.js'

async function openDirectory(value: string) {
  let name = value.trim()
  if (/^(['"]).*\1$/.test(name)) name = name.slice(1, -1)
  if (!name) throw Error('Choose a project folder.')
  const dir = await realpath(resolve(name))
  if (parse(dir).root === dir) throw Error('Choose a project folder inside this drive.')
  if (!(await stat(dir)).isDirectory()) throw Error('Choose a directory, not a file.')
  return dir
}

export async function chooseFolder(term: Terminal, current?: string) {
  let value = '',
    error = ''
  while (true) {
    term.draw((s) =>
      panel(
        s,
        current ? 'Change folder' : 'Open a project',
        [
          heading(s.p),
          '',
          s.p.ink('Paste or drag a project folder here.'),
          s.p.muted(current ? tail('Current  ' + current, s.w) : 'The first scan is read-only.'),
          '',
          s.p.accent('› ') + tail(value, s.w - 4) + '▌',
          '',
          error ? s.p.warn(fit(error, s.w)) : s.p.muted('Enter a path and press Enter.'),
        ],
        0,
        current ? 'Enter  Open    Ctrl+U  Clear    Esc  Back' : 'Enter  Open    Ctrl+U  Clear    Esc  Quit',
      ),
    )
    const key = await term.key(true)
    if (key.name === 'escape') return
    if (key.name === 'return') {
      if (!value.trim()) return
      try {
        return await openDirectory(value)
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        error = code === 'ENOENT' ? 'Folder not found. Check the path.' : clean((e as Error).message)
      }
      continue
    }
    error = ''
    if (key.name === 'backspace') value = backspace(value)
    else if (key.ctrl && key.name === 'u') value = ''
    else if (key.str && clean(key.str) === key.str) {
      const incoming = key.str + term.takeText()
      if (value.length + incoming.length <= 4096) value += incoming
      else error = 'Folder path is too long.'
    }
  }
}
