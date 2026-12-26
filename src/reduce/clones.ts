import type { Node } from 'web-tree-sitter'
import type { Location, Proposal } from '../model.js'
import { fingerprint } from './fingerprint.js'
import { SimilarityIndex } from './similar.js'

interface Copy {
  location: Location
  end: number
  endLine: number
  bytes: number
  spelling: string
  meaningful: number
  key: string
}

/** Store only digests and locations. Tree nodes are released after each file. */
export class CloneIndex {
  private readonly similar?: SimilarityIndex
  constructor(warnings?: string[]) {
    if (warnings) this.similar = new SimilarityIndex(warnings)
  }
  private copies: Copy[] = []
  private counts = new Map<string, number>()

  collect(language: string, fn: Node, body: Node, location: Location) {
    const print = fingerprint(fn, body, language, this.similar?.intern)
    if (!print) return
    const { sequence, ...signature } = print
    if (!this.counts.has(print.key)) this.similar?.add(language, location, sequence, fn.endPosition.row + 1)
    this.counts.set(print.key, (this.counts.get(print.key) ?? 0) + 1)
    this.copies.push({
      ...signature,
      location,
      end: fn.endIndex,
      endLine: fn.endPosition.row + 1,
      bytes: Buffer.byteLength(body.text),
    })
  }

  proposals(): Proposal[] {
    const groups = new Map<string, Copy[]>()
    // Files and functions arrive in source order. A repeated outer function
    // already accounts for the bytes of its repeated nested functions.
    let previous: Copy | undefined
    for (const copy of this.copies) {
      if (this.counts.get(copy.key)! < 2) continue
      if (previous?.location.path === copy.location.path && previous.end >= copy.end) continue
      previous = copy
      const group = groups.get(copy.key)
      if (group) group.push(copy)
      else groups.set(copy.key, [copy])
    }
    const results: Proposal[] = []
    for (const copies of groups.values()) {
      if (copies.length < 2) continue
      const [first, ...others] = copies
      const renamed = others.some((copy) => copy.spelling !== first.spelling)
      const bytes = others.reduce((sum, copy) => sum + copy.bytes, 0)
      results.push({
        ...first.location,
        related: others.map((copy) => copy.location),
        rule: renamed ? 'duplicate.structure' : 'duplicate.body',
        kind: 'duplicate',
        risk: 'review',
        bytes,
        title: `Review ${copies.length} matching function bodies for shared logic`,
        evidence: [
          `${first.meaningful} substantive tokens per body. First occurrence in ${first.location.path} at line ${first.location.line}${first.endLine === first.location.line ? '' : '–' + first.endLine}.`,
          renamed
            ? 'The syntax matches after renaming local bindings. Literal values, operators and free names were retained.'
            : 'The same syntax and names recur after ignoring comments, formatting and optional semicolons.',
          `${bytes} bytes in additional bodies before extraction costs. Compare captured values, types, defaults and public contracts before sharing an implementation.`,
        ],
      })
    }
    return this.similar ? [...results, ...this.similar.pairs] : results
  }
}
