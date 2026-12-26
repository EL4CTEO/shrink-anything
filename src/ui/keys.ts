import { emitKeypressEvents, type Key } from 'node:readline'
import stringWidth from 'string-width'
import { clean, fit, palette, ttyColor } from '../display.js'
import { backspace, tail } from './text.js'
import { panel, type Screen } from './view.js'

type KeyStroke = { str: string; name: string; ctrl?: boolean }
export class Terminal {
  private waiter?: (key: KeyStroke) => void
  private textQueue: KeyStroke[] = []
  private acceptingText = false
  private render?: (screen: Screen) => string[]
  private active?: AbortController
  private closing = false
  private readonly colors = palette(ttyColor())
  private readonly handle = (str: string, key: Key) => {
    if (key.ctrl && key.name === 'c') {
      this.closing = true
      this.active?.abort()
    }
    if ((key.ctrl || key.meta) && !this.closing && !(this.acceptingText && key.ctrl && key.name === 'u'))
      return
    const listener = this.waiter
    this.waiter = undefined
    const stroke = { str: str ?? '', name: key.name ?? '', ctrl: key.ctrl }
    if (listener) listener(stroke)
    else if (this.acceptingText && str && clean(str) === str && this.textQueue.length < 1024)
      this.textQueue.push(stroke)
  }
  private readonly paint = () => {
    if (!this.render) return
    const s = this.screen
    const lines =
      s.w < 44 || s.h < 14 ? ['  Enlarge the window to 48 × 15.', '  Press Ctrl+C to exit.'] : this.render(s)
    const rows = lines.map((l) => (stringWidth(l) > s.w + 2 ? fit(l, s.w + 2) : l))
    process.stdout.write(
      '\x1b[H' +
        rows
          .slice(0, s.h)
          .map((l) => l + '\x1b[K')
          .join('\r\n') +
        '\x1b[J',
    )
  }
  get screen(): Screen {
    return { w: (process.stdout.columns ?? 80) - 4, h: (process.stdout.rows ?? 24) - 1, p: this.colors }
  }
  open() {
    emitKeypressEvents(process.stdin)
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.on('keypress', this.handle)
    process.stdout.on('resize', this.paint)
    process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J')
  }
  close() {
    process.stdin.off('keypress', this.handle)
    process.stdout.off('resize', this.paint)
    process.stdin.pause()
    process.stdin.setRawMode(false)
    process.stdin.unref?.()
    process.stdout.write('\x1b[0m\x1b[?25h\x1b[?1049l')
  }
  draw(render: (screen: Screen) => string[]) {
    this.render = render
    this.paint()
  }
  async key(text = false) {
    this.acceptingText = text
    if (!text) this.textQueue = []
    while (!this.closing) {
      const k =
        this.textQueue.shift() ??
        (await new Promise<KeyStroke>((resolve) => {
          this.waiter = resolve
        }))
      if (this.closing) break
      if (this.screen.w >= 44 && this.screen.h >= 14) return k
    }
    throw new Exit()
  }
  // Fold a burst of paste events into one redraw while editing a folder name.
  takeText() {
    return this.textQueue
      .splice(0)
      .map((k) => k.str)
      .join('')
  }
  async progress<T>(
    title: string,
    operation: (signal: AbortSignal, notify: (message: string) => void) => Promise<T>,
  ) {
    const controller = new AbortController()
    this.active = controller
    const steps: string[] = []
    const start = performance.now()
    const render = () =>
      this.draw((s) => {
        const seconds = (performance.now() - start) / 1000
        const spinner = '◐◓◑◒'[Math.floor(seconds * 8) % 4]
        return panel(
          s,
          title,
          steps
            .slice(-(s.h - 6))
            .map((item, i, all) =>
              i === all.length - 1
                ? s.p.accent(spinner + '  ') +
                  fit(item, s.w - 14) +
                  '  ' +
                  s.p.muted(seconds.toFixed(1) + 's')
                : s.p.muted('·  ' + fit(item, s.w - 5)),
            ),
          0,
          'Ctrl+C  Cancel',
        )
      })
    const timer = setInterval(render, 125)
    try {
      const data = await operation(controller.signal, (m) => {
        steps.push(m)
        render()
      })
      if (this.closing) throw new Exit()
      return data
    } finally {
      clearInterval(timer)
      this.active = undefined
    }
  }
  async page(title: string, text: string, confirm?: string) {
    let scroll = 0
    // Treat all project strings as untrusted. Only apply our own terminal styles.
    const rows = text.split('\n').map((t) => clean(t.replace(/\r$/, '').replaceAll('\t', '  ')))
    for (;;) {
      this.draw((s) => {
        const lines = rows.flatMap((row) => {
          const chunks: string[] = []
          let rest = row
          while (stringWidth(rest) > s.w) {
            const chunk = fit(rest, s.w).slice(0, -1)
            if (!chunk) break
            chunks.push(chunk)
            rest = rest.slice(chunk.length)
          }
          return [...chunks, rest].map((i) =>
            (row.startsWith('+')
              ? s.p.accent
              : row.startsWith('-')
                ? s.p.bad
                : row.startsWith('@@')
                  ? s.p.muted
                  : s.p.ink)(i),
          )
        })
        scroll = Math.max(0, Math.min(scroll, lines.length - (s.h - 5)))
        return panel(
          s,
          title,
          lines,
          scroll,
          confirm ? 'y  ' + confirm + '    Esc  Cancel' : '↑↓  Scroll    Esc  Back',
        )
      })
      const { name } = await this.key()
      if (confirm && name === 'y') return true
      if (['escape', 'q', 'n'].includes(name) || (!confirm && name === 'return')) return false
      if (name === 'down' || name === 'j') scroll++
      if (name === 'up' || name === 'k') scroll--
      if (name === 'pagedown' || name === 'space') scroll += this.screen.h - 5
      if (name === 'pageup') scroll -= this.screen.h - 5
      if (name === 'home') scroll = 0
      if (name === 'end') scroll = Number.MAX_SAFE_INTEGER
    }
  }
  async command(initial: string) {
    let value = initial,
      hint = ''
    while (true) {
      this.draw((s) =>
        panel(
          s,
          'Verify selected changes',
          [
            'Enter a trusted check command.',
            '',
            s.p.accent('› ') + tail(value, s.w - 4) + '▌',
            '',
            s.p.muted('A private copy runs with your permissions.'),
            s.p.muted('Arguments only. Shell operators are disabled.'),
            '',
            s.p.warn(fit(hint, s.w)),
          ],
          0,
          'Enter  Review    Ctrl+U  Clear    Esc  Back',
        ),
      )
      const { name, str, ctrl } = await this.key(true)
      if (name === 'escape') return
      if (name === 'return') {
        try {
          return argumentsOf(value)
        } catch (error) {
          hint = (error as Error).message
        }
      } else if (name === 'backspace') value = backspace(value)
      else if (ctrl && name === 'u') value = ''
      else if (!ctrl && str && !/[\u0000-\u001f\u007f]/.test(str) && value.length < 1024) value += str
    }
  }
}
export class Exit extends Error {}

export function argumentsOf(line: string) {
  const values: string[] = []
  let token = '',
    quote = '',
    started = false
  for (const char of line.trim()) {
    if (quote) {
      if (char === quote) quote = ''
      else token += char
    } else if (char === '"' || char === "'") {
      quote = char
      started = true
    } else if (/\s/.test(char)) {
      if (started) values.push(token)
      token = ''
      started = false
    } else {
      if (/[|;&<>]/.test(char)) throw new Error('Use a project test script for shell commands.')
      token += char
      started = true
    }
  }
  if (quote) throw new Error('Close the quoted argument.')
  if (started) values.push(token)
  if (!values[0]) throw new Error('A check is required.')
  return values
}
