import type { Node } from 'web-tree-sitter'
import type { Proposal } from '../model.js'
import { field } from './syntax.js'

const sensitive =
  /shrink-ignore|@(?:keep|preserve)\b|do not (?:modify|edit|remove|simplify)|code generated|(?:\/\/|\/\*)[ \t]*(?:line\s|go:(?!build\b)|export\b)/i
const simpleType = /^(?:\[\])?\*?(?:[A-Za-z_]\w*\.)?[A-Za-z_]\w*$/
const names = /^[A-Za-z_]\w*(?:, [A-Za-z_]\w*)*$/

interface Part {
  node: Node
  label: string
  type: string
}

function part(text: string, node: Node, kind: string): Part | undefined {
  if (node.type !== kind || !field(node, 'name')) return
  const type = field(node, 'type')
  if (!type || type.endIndex !== node.endIndex || !simpleType.test(type.text)) return
  const prefix = text.slice(node.startIndex, type.startIndex)
  const label = prefix.trimEnd()
  if (!names.test(label) || !/^[ \t]+$/.test(prefix.slice(label.length)) || label.split(', ').includes('_'))
    return
  return { node, label, type: type.text }
}

// Adjacent names can share exactly the same type syntax. No type resolution,
// inference or substitutions. Never move a name past another declaration.
function parameters(path: string, text: string, list: Node): Proposal[] {
  const found: Proposal[] = []
  const parts = list.namedChildren.map((n) => n && part(text, n, 'parameter_declaration'))
  for (let i = 0; i < parts.length; i++) {
    const first = parts[i]
    if (!first) continue
    let last = first
    let label = first.label
    while (i + 1 < parts.length) {
      const next = parts[i + 1]
      if (!next || next.type !== first.type || text.slice(last.node.endIndex, next.node.startIndex) !== ', ')
        break
      label += ', ' + next.label
      last = next
      i++
    }
    if (last === first || label.length > 64 || label.split(', ').length > 4) continue
    const start = first.node.startIndex
    const end = last.node.endIndex
    found.push({
      path,
      line: first.node.startPosition.row + 1,
      name: label,
      rule: 'simplify.go-parameters',
      kind: 'simplify',
      risk: 'safe',
      title: 'Share the Go parameter type for ' + label,
      evidence: [
        'Adjacent named parameters or results use identical type syntax on one line. Their order and types stay the same.',
      ],
      edits: [{ path, start, end, replacement: label + ' ' + first.type }],
    })
  }
  return found
}

// Treat a complete plain struct as one alignment unit. Reject embedded fields,
// tags, comments, blank separators and mixed indentation rather than moving
// trivia across field boundaries.
function fields(path: string, text: string, list: Node): Proposal | undefined {
  const parts: Part[] = []
  for (const node of list.namedChildren) {
    const row = node && part(text, node, 'field_declaration')
    if (!row) return
    parts.push(row)
  }
  const first = parts[0]
  const start = first.node.startIndex
  const end = parts[parts.length - 1].node.endIndex
  const separator = text.slice(list.startIndex + 1, start)
  if (!/^\r?\n[ \t]+$/.test(separator) || !/^\r?\n[ \t]*\}$/.test(text.slice(end, list.endIndex))) return
  const rows: { label: string; type: string }[] = []
  let merged = false
  for (let i = 0; i < parts.length; i++) {
    const { node, label, type } = parts[i]
    if (i > 0 && text.slice(parts[i - 1].node.endIndex, node.startIndex) !== separator) return
    const previous = rows.at(-1)
    if (previous?.type === type) {
      previous.label += ', ' + label
      // Keep exported and private names on separate documentation lines.
      const labels = previous.label.split(', ')
      const exported = /^[A-Z]/.test(previous.label)
      if (labels.length > 3 || labels.some((name) => /^[A-Z]/.test(name) !== exported)) return
      merged = true
    } else {
      rows.push({ label, type })
    }
  }
  if (!merged) return
  const width = Math.max(...rows.map((r) => r.label.length))
  const indent = separator.slice(separator.indexOf('\n') + 1).replaceAll('\t', '        ').length
  if (rows.some((r) => width + 1 + r.type.length + indent > 88)) return
  const replacement = rows.map(({ label, type }) => label.padEnd(width) + ' ' + type).join(separator)
  if (replacement.length >= end - start) return
  const owner = list.parent?.parent
  const name = owner?.type === 'type_spec' ? field(owner, 'name')?.text : undefined
  return {
    path,
    line: first.node.startPosition.row + 1,
    name: name ?? first.label,
    rule: 'simplify.go-fields',
    kind: 'simplify',
    risk: 'safe',
    title: name ? 'Group adjacent Go fields in ' + name : 'Group adjacent Go fields with the same type',
    evidence: [
      'The complete struct contains only named, untagged fields with simple types. Short adjacent groups retain every field name, type and position in declaration order.',
    ],
    edits: [{ path, start, end, replacement }],
  }
}

export function conciseGo(path: string, text: string, root: Node): Proposal[] {
  if (root.hasError || /_test\.go$/i.test(path) || sensitive.test(text)) return []
  for (const item of root.descendantsOfType('import_spec')) {
    const name = item && field(item, 'path')?.text
    if (!name || name.slice(1, -1) === 'C' || name.includes('\\')) return []
  }
  const found: Proposal[] = []
  for (const list of root.descendantsOfType(['parameter_list', 'field_declaration_list'])) {
    if (
      !list ||
      list.namedChildCount < 2 ||
      list.namedChildCount > 32 ||
      list.endIndex - list.startIndex > 2048
    )
      continue
    if (
      /\/\/|\/\*/.test(list.text) ||
      /nolint\b/.test(text.slice(Math.max(0, list.startIndex - 160), list.endIndex + 100))
    )
      continue
    if (list.type === 'parameter_list') {
      found.push(...parameters(path, text, list))
    } else {
      const proposal = fields(path, text, list)
      if (proposal) found.push(proposal)
    }
  }
  return found
}
