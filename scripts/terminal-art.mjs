// After npm run build, run node scripts/terminal-art.mjs [output-directory] on Windows.
// The only project scanned is a fresh, disposable copy of the bundled demo.
import { mkdtempDisposableSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Resvg } from '@resvg/resvg-js'
import stringWidth from 'string-width'
import { sample } from '../dist/demo.js'
import { clean, palette, patch, verdict } from '../dist/display.js'
import { select } from '../dist/edits.js'
import { scan, check, deliver } from '../dist/engine.js'
import { undo } from '../dist/transaction/index.js'
import { breakdown, overview } from '../dist/ui/overview.js'
import { browse, home, visible, pageContent, panel } from '../dist/ui/view.js'

process.env.SHRINK_THEME = 'dark'
delete process.env.SHRINK_LOGO

const assets = process.argv[2]
  ? resolve(process.argv[2])
  : fileURLToPath(new URL('../docs/assets/', import.meta.url))
const fonts = join(process.env.WINDIR || 'C:/Windows', 'Fonts')
const fontFiles = ['consola.ttf', 'consolab.ttf', 'seguisym.ttf'].map((name) => join(fonts, name))
const cell = 16
const row = 32
const paper = '#F3F0E7'
const ink = '#111413'
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' })
const escape = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

async function orchard() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'shrink-terminal-'))
  try {
    const root = join(temp.path, 'orchard')
    for (const [path, content] of Object.entries(sample)) {
      const target = join(root, path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content, { flag: 'wx' })
    }
    const analysis = await scan(root)
    if (!process.argv.includes('--frames')) return { analysis }
    const plan = await check(analysis, undefined, {
      argv: [process.execPath, '--test'],
      timeoutMs: 30000,
      maxRuns: 8,
    })
    if (plan.accepted.length !== analysis.summary.eligible || !plan.accepted.length)
      throw Error('Orchard failed verification.')
    const session = await deliver(analysis, plan)
    await undo(root, session.id)
    if ((await scan(root)).fingerprint !== analysis.fingerprint) throw Error('Orchard did not restore.')
    return { analysis, plan, session }
  } finally {
    temp.remove()
  }
}

// Keep SGR attributes independent. The view resets the foreground several
// times while a single selection background spans the entire line.
function* runs(line) {
  let color = paper,
    background,
    bold = false
  for (const part of line.split(/(\x1b\[[\d;]*m)/)) {
    if (!part) continue
    if (!part.startsWith('\x1b')) {
      yield { text: part, color, background, bold }
      continue
    }
    const codes = part.slice(2, -1).split(';').map(Number)
    if (codes[0] === 38 || codes[0] === 48) {
      if (codes[1] !== 2 || codes.length !== 5) throw Error('Expected truecolor output')
      const rgb = 'rgb(' + codes.slice(2).join(',') + ')'
      if (codes[0] === 38) color = rgb
      else background = rgb
    } else if (codes[0] === 1 || codes[0] === 22) bold = codes[0] === 1
    else if (codes[0] === 39) color = paper
    else if (codes[0] === 49) background = undefined
    else throw Error('Unhandled terminal style ' + codes.join(';'))
  }
}

function render(name, columns, rows, view) {
  // Match Terminal.screen and split its one reserved row into equal padding.
  const screen = { w: columns - 4, h: rows - 1, p: palette(true) }
  const lines = view(screen)
  const width = columns * cell,
    height = rows * row
  const shapes = []
  function rect(x, y, w, h, fill) {
    shapes.push(
      '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" fill="' + fill + '"/>',
    )
  }
  rect(0, 0, width, height, ink)
  for (const [index, line] of lines.entries()) {
    let x = 0
    const y = row * (index + 0.5)
    for (const { text, color, background, bold } of runs(line)) {
      if (background) rect(x, y, stringWidth(text) * cell, row, background)
      for (const { segment } of graphemes.segment(text)) {
        const w = stringWidth(segment) * cell
        // Draw the terminal's block elements and box rules edge to edge.
        if (segment === '█') rect(x, y, w, row, color)
        else if (segment === '▀') rect(x, y, w, row / 2, color)
        else if (segment === '▄') rect(x, y + row / 2, w, row / 2, color)
        else if (segment === '─') rect(x, y + row / 2 - 1, w, 2, color)
        else if (segment === '│') rect(x + w / 2 - 1, y, 2, row, color)
        else if (segment !== ' ') {
          const symbol = segment === '✓' ? ' font-family="Segoe UI Symbol" font-size="24"' : ''
          shapes.push(
            '<text x="' +
              (x + w / 2) +
              '" y="' +
              (y + 24) +
              '" fill="' +
              color +
              '" font-weight="' +
              (bold ? 700 : 400) +
              '"' +
              symbol +
              '>' +
              escape(segment) +
              '</text>',
          )
        }
        x += w
      }
    }
    if (x !== stringWidth(line) * cell || x > width)
      throw Error('Terminal width mismatch on row ' + (index + 1))
  }
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
    width +
    '" height="' +
    height +
    '" font-family="Consolas, Segoe UI Symbol" font-size="29" text-anchor="middle">' +
    shapes.join('') +
    '</svg>'
  const image = new Resvg(svg, {
    font: { fontFiles, loadSystemFonts: false, defaultFontFamily: 'Consolas' },
  }).render()
  writeFileSync(join(assets, name + '.png'), image.asPng())
  console.log(name, width + '×' + height)
}

const { analysis: a, plan, session } = await orchard()
for (const warning of a.project.warnings) console.warn('Orchard scan warning:', clean(warning))
const items = visible(a, 0, '')
const cursor = items.findIndex((item) => item.kind === 'code' && item.risk === 'safe')
if (cursor < 0) throw Error('Orchard has no eligible code finding to preview.')
// The same selection as pressing "a" in the All view, then moving to Code.
const marked = new Set(select(a.findings).map((f) => f.id))
const state = { cursor, marked, filter: 0, query: '', searching: false, note: '' }
mkdirSync(assets, { recursive: true })
render('console', 100, 25, (s) => home(s, basename(a.project.root), 0))
render('review', 114, 26, (s) => browse(s, a, state, items))
const groups = breakdown(a)
render('overview', 120, 16, (s) => overview(s, a, groups))

if (process.argv.includes('--frames')) {
  const size = [106, 24]
  const frame = (i, view) => render('frame-' + i, ...size, view)
  const selected = new Set()
  let next = 0
  frame(next++, (s) => home(s, basename(a.project.root), 0))
  for (const [cursor, item] of items.entries()) {
    if (!marked.has(item.id)) continue
    const draw = (s) => browse(s, a, { ...state, cursor, marked: selected }, items)
    frame(next++, draw)
    selected.add(item.id)
    frame(next++, draw)
  }
  frame(next++, (s) => overview(s, a, groups))
  frame(next++, (s) => browse(s, a, state, items))
  const drawPage = (title, body, confirm) => {
    const lines = pageContent(body)
    frame(next++, (s) =>
      panel(s, title, lines(s), 0, confirm ? 'y  ' + confirm + '    Esc  Cancel' : '↑↓  Scroll    Esc  Back'),
    )
  }
  const diff = patch(a, plan.accepted)
  drawPage('Proposed diff', diff)
  drawPage(
    'Review verified changes',
    verdict(plan, palette(false)) + '\n' + diff,
    'Apply ' + plan.accepted.length + ' verified',
  )
  drawPage('Applied', verdict(plan, palette(false), session) + '\n' + session.paths.join('\n'))
  drawPage('Restored', session.paths.length + ' file(s) restored.')
}
