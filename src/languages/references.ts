import type { Project } from '../model.js'
import { unreachableGroups } from '../semantic/graph.js'

interface Use {
  path: string
  index: number
}
interface Mentions {
  first?: Use
  last?: Use
  document?: string
}

const documentation = /^\.(?:mdx?|rst|txt|adoc|markdown)$/i
const identifier = /[_\p{ID_Start}][_\p{ID_Continue}]*/gu
const dotted = /\.[._\p{ID_Continue}]+|[_\p{ID_Start}][._\p{ID_Continue}]*/gu
const hyphenated = /--[_\p{ID_Start}][_\p{ID_Continue}-]*|[_\p{ID_Start}][_\p{ID_Continue}-]*/gu

function key(name: string): string {
  // Python identifiers compare equal after NFKC normalization. For other
  // languages a collision only suppresses a finding.
  return /[^\x00-\x7f]/.test(name) ? name.normalize('NFKC') : name
}

/**
 * Track the bounds of all project mentions of each candidate name, including
 * strings, templates and comments. First/last suffice to prove containment in
 * one declaration because each file is scanned once in source order.
 */
export class ReferenceIndex {
  private dots = false
  private dashes = false
  private exact = new Map<string, Mentions>()
  private folded = new Map<string, Mentions>()

  track(name: string, insensitive: boolean) {
    if (name.includes('.')) this.dots = true
    if (name.includes('-')) this.dashes = true
    if (insensitive) this.folded.set(key(name).toLowerCase(), {})
    else this.exact.set(key(name), {})
  }

  scan(project: Project) {
    if (!this.exact.size && !this.folded.size) return
    for (const file of project.files) {
      if (!file.text) continue
      const document = documentation.test(file.ext)
      // Go assembler uses a middle dot to qualify package symbols. Unicode's
      // ID_Continue would otherwise consume 'pkg·helper' as a single name.
      const source = /^\.(?:s|asm)$/i.test(file.ext) ? file.text.replaceAll('·', ' ') : file.text
      const patterns = [identifier]
      if (this.dots) patterns.push(dotted)
      if (this.dashes) patterns.push(hyphenated)
      for (const pattern of patterns)
        for (const match of source.matchAll(pattern)) {
          if (pattern !== identifier && !/[.-]/.test(match[0])) continue
          const name = key(match[0])
          const exact = this.exact.get(name)
          const folded = this.folded.size ? this.folded.get(name.toLowerCase()) : undefined
          if (!exact && !folded) continue
          for (const mentions of [exact, folded]) {
            if (!mentions) continue
            if (document) {
              mentions.document ??= file.path
            } else {
              mentions.last = { path: file.path, index: match.index }
              mentions.first ??= mentions.last
            }
          }
        }
    }
  }

  lookup(name: string, insensitive: boolean, path: string, start: number, end: number) {
    const mentions = insensitive ? this.folded.get(key(name).toLowerCase()) : this.exact.get(key(name))
    if (!mentions) throw new Error('Untracked declaration')
    return {
      external: [mentions.first, mentions.last].some(
        (use) => use && (use.path !== path || use.index < start || use.index >= end),
      ),
      document: mentions.document,
      seen: !!mentions.first,
    }
  }

  /**
   * Candidates are disjoint, complete top-level functions already eligible
   * for removal in isolation. Keep cross-file and documentation references
   * out of the graph. Every other mention outside a candidate is a root.
   */
  privateGroups<T extends { name: string; start: number; end: number }>(
    path: string,
    text: string,
    candidates: T[],
    insensitive = false,
    language?: string,
  ): T[][] {
    if (candidates.length < 2) return []
    const normalize = (s: string) => (insensitive ? key(s).toLowerCase() : key(s))
    const local = candidates.filter(({ name }) => {
      const { seen, external, document } = this.lookup(name, insensitive, path, 0, text.length)
      return seen && !external && !document
    })
    if (
      local.length < 2 ||
      !local.some((f) => this.lookup(f.name, insensitive, path, f.start, f.end).external)
    )
      return []

    local.sort((a, b) => a.start - b.start)
    const graph = new Map<T, Set<T>>()
    const roots = new Set<T>()
    const names = new Map<string, T>()
    for (const fn of local) {
      const name = normalize(fn.name)
      const duplicate = names.get(name)
      if (duplicate) {
        roots.add(duplicate)
        roots.add(fn)
      }
      names.set(name, fn)
      graph.set(fn, new Set())
    }

    // Sweep the file once in source order. The broad lexical scan also keeps
    // function values, callback names in strings, comments and shadowing.
    let cursor = 0
    const words = language === 'r' ? dotted : language === 'powershell' ? hyphenated : identifier
    for (const mention of text.matchAll(words)) {
      const target = names.get(normalize(mention[0]))
      if (!target) continue
      while (cursor < local.length && local[cursor].end <= mention.index) cursor++
      const owner = local[cursor]
      if (!owner || mention.index < owner.start) roots.add(target)
      else if (owner !== target) graph.get(owner)!.add(target)
    }
    return unreachableGroups(graph, roots).filter((group) => group.length > 1)
  }
}
