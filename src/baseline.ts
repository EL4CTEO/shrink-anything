import { createHash } from 'node:crypto'
import { digest, indexOf } from './edits.js'
import { profileKey } from './scope.js'
import { kinds, type Analysis } from './engine.js'
import type { Edit, Finding, Location, SourceFile } from './model.js'

const format = 'shrink-anything/baseline'
const version = 1
const token = (data: unknown) => digest(JSON.stringify(data))
const lf = (value: string) => value.replace(/\r\n/g, '\n')
const isToken = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

function scope(a: Analysis) {
  if (a.cached) throw new Error('Baselines require a fresh scan. Omit --cache.')
  const only = [...new Set(a.options.only ?? kinds)].sort()
  // Ignore rules are order-sensitive. Do not bind a checkout path, the baseline
  // file itself, or the inventory of code under analysis.
  const ignores = a.project.files
    .filter((file) => /(?:^|\/)\.(?:gitignore|shrinkignore)$/.test(file.path))
    .map((file) => token([file.path, file.text === null ? file.hash : lf(file.text)]))
    .sort()
  return token([only, a.options.exclude ?? [], ignores, ...profileKey(a.options)])
}

function read(raw: string): { scope: string; entries: string[] } {
  const invalid = new Error('Invalid baseline. Use a file created by --save-baseline.')
  let value: unknown
  try {
    value = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    throw invalid
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid
  const data = value as Record<string, unknown>
  if (data.format !== format) throw invalid
  if (data.version !== version) throw new Error('Unsupported baseline version. Save a new baseline.')
  // This flat schema permits only four keys and no colons in string values.
  // Counting separators also rejects duplicate keys silently merged by JSON.parse.
  if (
    Object.keys(data).length !== 4 ||
    raw.split(':', 6).length !== 5 ||
    !isToken(data.scope) ||
    !Array.isArray(data.entries) ||
    !data.entries.every(isToken)
  )
    throw invalid
  return { scope: data.scope, entries: data.entries }
}

export function tokens(a: Pick<Analysis, 'project' | 'findings'>): string[] {
  const files = indexOf(a.project)
  const lines = new Map<string, string[]>()
  const tails = new Map<string, Map<number, string>>()
  const packages = new Map<string, Map<string, string>>()
  function source(path: string) {
    const file = files.get(path)
    if (!file) throw new Error('Cannot baseline a finding with an unknown source file.')
    return file
  }
  function rows(file: SourceFile) {
    let value = lines.get(file.path)
    if (!value) {
      const eol = /^\.[cm]?[jt]sx?$/.test(file.ext) ? /\r\n|[\n\r\u2028\u2029]/ : /\r\n|\n|\r/
      value = file.text!.replace(/^\uFEFF/, '').split(eol)
      lines.set(file.path, value)
    }
    return value
  }
  // A single manifest line can contain many dependencies, or a single version
  // can be on the next line. Bind an npm review to its own table and value.
  function npmDeclaration(file: SourceFile, name: string) {
    let entries = packages.get(file.path)
    if (!entries) {
      entries = new Map()
      const data = JSON.parse(file.text!.replace(/^\uFEFF/, ''))
      for (const section of ['dependencies', 'devDependencies']) {
        for (const [key, spec] of Object.entries(data[section] ?? {})) {
          entries.set(key, token([section, spec]))
        }
      }
      packages.set(file.path, entries)
    }
    return entries.get(name)
  }
  // A review can point at a function signature with no exact end offset.
  // Conservatively cover its entire remaining source, so a changed body cannot
  // inherit the exception. One reverse pass per file avoids rehashing suffixes.
  function needsTail(f: Finding) {
    return (
      !f.edits?.length &&
      (f.kind === 'code' ||
        f.kind === 'simplify' ||
        (f.kind === 'duplicate' && f.rule !== 'inventory.identical-file'))
    )
  }
  for (const f of a.findings) {
    if (!needsTail(f)) continue
    for (const loc of [f, ...(f.related ?? [])]) {
      const anchors = tails.get(loc.path) ?? new Map<number, string>()
      anchors.set(loc.line, '')
      tails.set(loc.path, anchors)
    }
  }
  for (const [path, anchors] of tails) {
    const file = source(path)
    if (file.text === null) continue
    const data = rows(file)
    const hash = createHash('sha256')
    for (let i = data.length - 1; i >= 0; i--) {
      hash.update(data[i]).update('\n')
      if (anchors.has(i + 1)) anchors.set(i + 1, hash.copy().digest('hex'))
    }
  }
  function anchor(f: Finding, loc: Location) {
    const file = source(loc.path)
    let material = file.hash
    if (
      file.text !== null &&
      f.kind !== 'asset' &&
      f.kind !== 'file' &&
      f.rule !== 'inventory.identical-file'
    ) {
      const line = rows(file)[loc.line - 1]
      if (line === undefined) throw new Error('Cannot baseline a finding outside its source file.')
      const declaration =
        f.rule === 'inventory.unused-npm' && loc.name && !f.edits?.length
          ? npmDeclaration(file, loc.name)
          : undefined
      material = needsTail(f) ? tails.get(loc.path)!.get(loc.line)! : (declaration ?? digest(line))
    }
    return token([loc.path, loc.name, material])
  }
  function span(edit: Edit) {
    const file = source(edit.path)
    if ('delete' in edit) return token([edit.path, 'delete', file.hash])
    if ('binary' in edit)
      return token([edit.path, 'binary', file.hash, digest(Buffer.from(edit.binary, 'base64'))])
    if (
      file.text === null ||
      !Number.isSafeInteger(edit.start) ||
      !Number.isSafeInteger(edit.end) ||
      edit.start < 0 ||
      edit.end <= edit.start ||
      edit.end > file.text.length
    )
      throw new Error('Cannot baseline an invalid edit range.')
    const before = lf(file.text.slice(edit.start, edit.end)).replace(/\n$/, '')
    return token([edit.path, 'replace', before, lf(edit.replacement)])
  }
  return a.findings.map((f) =>
    token([
      f.kind,
      f.rule,
      f.risk,
      anchor(f, f),
      (f.related ?? []).map((loc) => anchor(f, loc)).sort(),
      (f.edits ?? []).map(span).sort(),
    ]),
  )
}

/** Portable and deterministic. No paths, source, replacement text or labels leave the scan. */
export function encodeBaseline(a: Analysis): string {
  return JSON.stringify({ format, version, scope: scope(a), entries: tokens(a).sort() }, null, 2) + '\n'
}

/** Consume one exception per matching occurrence, preserving the current scan's ranking. */
export function compareBaseline(
  a: Analysis,
  raw: string,
): { added: Finding[]; unchanged: number; resolved: number } {
  const expected = scope(a)
  const baseline = read(raw)
  if (baseline.scope !== expected)
    throw new Error(
      'Baseline scope mismatch. Match --deep, --only, --exclude, analysis options, entry points and project ignore rules or save a new baseline.',
    )
  const counts = new Map<string, number>()
  for (const key of baseline.entries) counts.set(key, (counts.get(key) ?? 0) + 1)
  const added: Finding[] = []
  const current = tokens(a)
  for (const [index, key] of current.entries()) {
    const count = counts.get(key) ?? 0
    if (count) counts.set(key, count - 1)
    else added.push(a.findings[index])
  }
  const unchanged = current.length - added.length
  return { added, unchanged, resolved: baseline.entries.length - unchanged }
}
