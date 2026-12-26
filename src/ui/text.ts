import stringWidth from 'string-width'
import { clean, fit } from '../display.js'

const chars = new Intl.Segmenter('en', { granularity: 'grapheme' })
export function backspace(value: string) {
  return value.slice(0, chars.segment(value).containing(value.length - 1)?.index ?? 0)
}

/** Keep the text next to an insertion cursor visible, including wide glyphs. */
export function tail(value: string, width: number) {
  if (width < 1) return ''
  const text = clean(value)
  if (stringWidth(text) <= width) return text
  const cells = chars.segment(text)
  let i = text.length,
    n = 1
  while (i > 0) {
    const cell = cells.containing(i - 1)!
    n += stringWidth(cell.segment)
    if (n > width) break
    i = cell.index
  }
  return '…' + text.slice(i)
}

/** Show both the containing directory and the filename or line number. */
export function compactPath(value: string, width: number) {
  const text = clean(value)
  if (stringWidth(text) <= width) return text
  const first = fit(text, Math.floor(width / 3)).slice(0, -1)
  return first + tail(text, width - stringWidth(first))
}
