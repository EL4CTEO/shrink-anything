import { labels } from '../display.js'
import { compare, select } from '../edits.js'
import type { Analysis } from '../engine.js'

export const filters = ['All', 'Ready', 'Review', 'Code', 'Files', 'Packages', 'Assets', 'Clones', 'Simplify']
export const sorts = ['Ranked', 'Size', 'Path', 'Rule'] as const
export interface BrowserState {
  cursor: number
  filter: number
  query: string
  searching: boolean
  marked: Set<string>
  note: string
  sort?: (typeof sorts)[number]
  markedOnly?: boolean
  stale?: boolean
}

export function visible(
  a: Analysis,
  filter: number,
  query: string,
  state?: Pick<BrowserState, 'marked' | 'markedOnly' | 'sort'>,
) {
  const q = query.toLowerCase()
  const items = a.findings.filter((f) => {
    if (
      (state?.markedOnly && !state.marked.has(f.id)) ||
      (filter === 1 && f.risk !== 'safe') ||
      (filter === 2 && f.risk !== 'review') ||
      (filter > 2 && labels[f.kind] !== filters[filter])
    )
      return false
    return !q || [f.name, f.path, f.title, f.rule, f.id].some((value) => value?.toLowerCase().includes(q))
  })
  // Sort a filtered copy only. Scanner order still decides between overlapping edits.
  switch (state?.sort) {
    case 'Size':
      return items.sort((x, y) => y.bytes - x.bytes)
    case 'Path':
      return items.sort((x, y) => compare(x.path, y.path) || x.line - y.line)
    case 'Rule':
      return items.sort((x, y) => compare(x.rule, y.rule))
    default:
      return items
  }
}

export function toggleEligible(a: Analysis, state: BrowserState, items: Analysis['findings']) {
  const eligible = new Set(items.filter((f) => f.risk === 'safe').map((f) => f.id))
  if (!eligible.size) {
    state.note = 'No eligible changes in this filter.'
    return
  }
  const chosen = select([
    ...a.findings.filter((f) => state.marked.has(f.id)),
    ...a.findings.filter((f) => eligible.has(f.id) && !state.marked.has(f.id)),
  ])
  if (chosen.length === state.marked.size) {
    for (const id of eligible) state.marked.delete(id)
  } else state.marked = new Set(chosen.map((f) => f.id))
}

export function reconcile(state: BrowserState, fresh: Analysis) {
  // IDs bind the source and edits. The same ID can still become review-only
  // when a consumer changes, so require a fresh, independent edit as well.
  const retained = select(fresh.findings.filter((f) => state.marked.has(f.id)))
  const removed = state.marked.size - retained.length
  state.marked = new Set(retained.map((f) => f.id))
  state.stale = false
  state.note = removed
    ? 'Cleared ' + removed + ' stale mark' + (removed === 1 ? '' : 's') + ' after rescan.'
    : 'Rescanned in ' + fresh.elapsedMs + ' ms.'
}
