import { createHash } from 'node:crypto'
import type { Change, Edit, Finding, Project, Proposal, SourceFile } from './model.js'

export const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
export const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
export const indexOf = (project: Project) => new Map(project.files.map((file) => [file.path, file]))

/** Bind all inputs including protected consumers. A new reference invalidates a reviewed plan. */
export function fingerprint(project: Project): string {
  const hash = createHash('sha256')
  if (project.discoveryWarnings?.length)
    hash.update(JSON.stringify(['discovery', ...project.discoveryWarnings]))
  for (const f of project.files) hash.update(JSON.stringify([f.path, f.hash, f.protected]))
  return hash.digest('hex')
}

function binaryReplacement(file: SourceFile, encoded: string): Buffer {
  if (
    file.text !== null ||
    file.ext !== '.png' ||
    !encoded ||
    encoded.length > 4 * Math.ceil(Math.min(file.bytes, 8 * 1024 * 1024) / 3)
  )
    throw new Error('Invalid binary edit: ' + file.path)
  const data = Buffer.from(encoded, 'base64')
  if (
    data.length >= file.bytes ||
    data.toString('base64') !== encoded ||
    data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a'
  )
    throw new Error('Invalid binary replacement: ' + file.path)
  return data
}

function width(file: SourceFile, edit: Edit) {
  if (file.protected) throw new Error('Protected path: ' + file.path)
  if ('delete' in edit) return file.bytes
  if ('binary' in edit) return file.bytes - binaryReplacement(file, edit.binary).length
  const { text } = file
  if (
    text === null ||
    !Number.isSafeInteger(edit.start) ||
    !Number.isSafeInteger(edit.end) ||
    edit.start < 0 ||
    edit.start >= edit.end ||
    edit.end > text.length ||
    !text.slice(edit.start, edit.end).isWellFormed() ||
    !edit.replacement.isWellFormed()
  )
    throw new Error('Invalid edit range: ' + file.path)
  return Buffer.byteLength(text.slice(edit.start, edit.end)) - Buffer.byteLength(edit.replacement)
}

export function normalize(project: Project, proposals: Proposal[]): Finding[] {
  const files = indexOf(project)
  const unique = new Map<string, Finding>()
  for (const p of proposals) {
    const file = files.get(p.path)
    if (!file || file.protected) continue
    const edits = p.edits ?? []
    let saved = 0
    const versions: string[] = []
    for (const edit of edits) {
      const target = files.get(edit.path)
      if (!target) throw new Error('Unknown edit path: ' + edit.path)
      saved += width(target, edit)
      versions.push(target.hash)
    }
    const id = digest(JSON.stringify([p.rule, p.path, p.line, p.name, file.hash, edits, versions])).slice(
      0,
      12,
    )
    const bytes = Math.max(0, edits.length ? saved : (p.bytes ?? 0))
    const risk = p.risk === 'safe' && edits.length && saved > 0 ? 'safe' : 'review'
    const { edits: _edits, ...rest } = p
    unique.set(id, { ...rest, id, bytes, risk, ...(risk === 'safe' && { edits }) })
  }
  return [...unique.values()].sort(
    (a, b) =>
      compare(b.risk, a.risk) ||
      b.bytes - a.bytes ||
      compare(a.path, b.path) ||
      a.line - b.line ||
      compare(a.id, b.id),
  )
}

export function overlaps(a: Edit, b: Edit) {
  return a.path === b.path && (!('start' in a) || !('start' in b) || (a.start < b.end && b.start < a.end))
}

/** Stable greedy selection handles nested findings without double-counting savings. */
export function select(findings: Finding[], ids?: string[]): Finding[] {
  const requested = ids ? new Set(ids) : null
  const used = new Map<string, Edit[]>()
  const result: Finding[] = []
  for (const finding of findings) {
    if (requested && !requested.has(finding.id)) continue
    if (finding.risk !== 'safe' || !finding.edits?.length) {
      if (requested) throw new Error('Review only: ' + finding.id)
      continue
    }
    if (finding.edits.some((e) => used.get(e.path)?.some((other) => overlaps(e, other)))) {
      if (requested) throw new Error('Overlapping changes. Select one at a time: ' + finding.id)
      continue
    }
    for (const e of finding.edits) {
      const existing = used.get(e.path)
      if (existing) existing.push(e)
      else used.set(e.path, [e])
    }
    requested?.delete(finding.id)
    result.push(finding)
  }
  if (requested?.size) throw new Error('Unknown or stale ID. Rescan first: ' + [...requested].join(', '))
  return result
}

export function changesFor(project: Project, findings: Finding[]): Change[] {
  return materialize(project, findings, false)
}

/** Separate path for measured import changes. Never used by a source scan or a receipt. */
export function bundleChanges(project: Project, findings: Finding[]): Change[] {
  if (findings.some((f) => f.rule !== 'bundle.named-imports' || f.edits?.some((e) => !('start' in e))))
    throw new Error('Expected only import rewrites in the measured bundle plan.')
  return materialize(project, findings, true)
}

function materialize(project: Project, findings: Finding[], measured: boolean): Change[] {
  const files = indexOf(project)
  const paths = new Map<string, Edit[]>()
  for (const finding of findings) {
    if (finding.risk !== 'safe' || !finding.edits?.length) throw new Error('No automatic edit: ' + finding.id)
    for (const e of finding.edits) {
      const list = paths.get(e.path)
      if (list) list.push(e)
      else paths.set(e.path, [e])
    }
  }
  const changes: Change[] = []
  for (const [path, edits] of paths) {
    const file = files.get(path)
    if (!file) throw new Error('Unknown path: ' + path)
    if (edits.length === 1 && 'binary' in edits[0]) {
      if (file.protected) throw new Error('Protected path: ' + path)
      changes.push({ path, hash: file.hash, after: binaryReplacement(file, edits[0].binary) })
      continue
    }
    for (const edit of edits) width(file, edit)
    if (edits.length === 1 && 'delete' in edits[0]) {
      changes.push({ path, hash: file.hash, after: null })
      continue
    }
    const source = file.text
    if (source === null) throw new Error('Not editable as text: ' + path)
    edits.sort((a, b) => ('start' in a && 'start' in b ? a.start - b.start : 0))
    let offset = 0
    const chunks: string[] = []
    for (const edit of edits) {
      if (!('start' in edit) || edit.start < offset) throw new Error('Conflicting edits: ' + path)
      chunks.push(source.slice(offset, edit.start), edit.replacement)
      offset = edit.end
    }
    chunks.push(source.slice(offset))
    const after = Buffer.from(chunks.join(''))
    if (!measured && after.length >= file.bytes) throw new Error('Change does not shrink ' + path)
    changes.push({ path, hash: file.hash, after })
  }
  return changes.sort((a, b) => compare(a.path, b.path))
}
