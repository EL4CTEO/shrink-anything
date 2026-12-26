import type { Node } from 'web-tree-sitter'
import type { Proposal } from '../model.js'
import { field, named } from './syntax.js'

const exits = new Set(['return_statement', 'raise_statement', 'break_statement', 'continue_statement'])
const sensitive =
  /#\s*(?:fmt|yapf)\s*:\s*(?:off|disable)|shrink-ignore|do not (?:modify|edit|simplify)|\b(?:getsourcelines?|getsource|co_firstlineno|__firstlineno__|f_lineno|currentframe|linecache|settrace|_getframe)\b/i

function inFunction(node: Node) {
  let inside = false
  for (let item = node.parent; item; item = item.parent) {
    if (item.type === 'class_definition' && !inside) return false
    if (item.type === 'function_definition') inside = true
    // Unknown decorators can rewrite source or inspect the wrapped function.
    // Check outer functions and decorated classes as well as local methods.
    if (item.type === 'decorated_definition') {
      for (const decorator of named(item)) {
        if (decorator.type !== 'decorator') continue
        if (!/^@(?:property|cached_property|classmethod|staticmethod|final)$/.test(decorator.text))
          return false
      }
    }
  }
  return inside
}

// Each elif is a sibling. A single branch that falls through would
// incorrectly execute the moved fallback.
function branches(node: Node) {
  return [node, ...named(node).filter((c) => c.type === 'elif_clause')]
}

function transfers(clause: Node, depth: number): boolean {
  const body = field(clause, clause.type === 'else_clause' ? 'body' : 'consequence')
  const last = body?.lastNamedChild
  if (!last || last.startPosition.row <= clause.startPosition.row) return false
  if (last.type === 'if_statement' && depth < 4) {
    const fallback = last.lastNamedChild
    return (
      fallback?.type === 'else_clause' &&
      [...branches(last), fallback].every((child) => transfers(child, depth + 1))
    )
  }
  if (!exits.has(last.type)) return false
  if (last.type === 'break_statement' || last.type === 'continue_statement') {
    for (let item = clause.parent; item; item = item.parent) {
      if (item.type === 'function_definition') return false
      if (item.type === 'for_statement' || item.type === 'while_statement') return true
    }
    return false
  }
  return true
}

/** Shift only a complete, four-space-indented suite. Every nonempty line,
 * including continuations inside parentheses, must have the expected prefix. */
function outdent(text: string, block: Node, indent: string) {
  const start = text.lastIndexOf('\n', block.startIndex - 1) + 1
  const prefix = indent + '    '
  if (text.slice(start, block.startIndex) !== prefix) return
  const lines = text.slice(start, block.endIndex).split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === '' || lines[i] === '\r') continue
    if (!lines[i].startsWith(prefix)) return
    lines[i] = lines[i].slice(4)
  }
  return lines.join('\n')
}

function fallback(
  path: string,
  text: string,
  node: Node,
  clause: Node,
  indent: string,
): Proposal | undefined {
  const block = field(clause, 'body')
  if (!block || block.endIndex !== node.endIndex) return
  const start = text.lastIndexOf('\n', clause.startIndex - 1) + 1
  const end = block.endIndex
  if (text.slice(start, block.startIndex).replace('\r\n', '\n') !== indent + 'else:\n' + indent + '    ')
    return
  const replacement = outdent(text, block, indent)
  if (!replacement) return
  const line = clause.startPosition.row + 1
  if (branches(node).every((branch) => transfers(branch, 0))) {
    return {
      path,
      line,
      kind: 'simplify',
      risk: 'safe',
      rule: 'simplify.python-guard',
      title: 'Remove else after an unconditional exit',
      evidence: [
        'Every path through the preceding branches ends in return, raise, break or continue.',
        'The fallback stays in the same enclosing suite. Only its indentation and the else line change.',
      ],
      edits: [{ path, start, end, replacement }],
    }
  }
  const statements = named(block)
  if (
    statements.length !== 1 ||
    statements[0].type !== 'if_statement' ||
    !replacement.startsWith(indent + 'if ')
  )
    return
  return {
    path,
    line,
    kind: 'simplify',
    risk: 'safe',
    rule: 'simplify.python-elif',
    title: 'Fold the nested if into elif',
    evidence: [
      'The entire else suite is one if statement. Conditions, branches and evaluation order stay the same.',
    ],
    edits: [{ path, start, end, replacement: indent + 'el' + replacement.slice(indent.length) }],
  }
}

// Equality and ordering can return arbitrary objects. Only rely on tests
// whose result is a real bool, even when operands define special methods.
function booleanTest(condition: Node, text: string) {
  if (condition.type === 'not_operator') return true
  if (condition.type !== 'comparison_operator') return false
  const args = named(condition)
  return (
    args.length === 2 &&
    /^(?:is|is not|in|not in)$/.test(text.slice(args[0].endIndex, args[1].startIndex).trim())
  )
}

function nested(path: string, text: string, node: Node, indent: string, start: number): Proposal | undefined {
  const outer = field(node, 'consequence')
  if (!outer || outer.namedChildCount !== 1) return
  const inner = outer.firstNamedChild
  if (!inner || inner.type !== 'if_statement' || field(inner, 'alternative')) return
  const left = field(node, 'condition'),
    right = field(inner, 'condition'),
    block = field(inner, 'consequence')
  if (!left || !right || !block || !booleanTest(left, text) || block.endIndex !== node.endIndex) return
  if (
    ![
      'identifier',
      'attribute',
      'comparison_operator',
      'call',
      'subscript',
      'not_operator',
      'parenthesized_expression',
      'boolean_operator',
    ].includes(right.type)
  )
    return
  const newline = text.indexOf('\n', start)
  const eol = text[newline - 1] === '\r' ? '\r\n' : '\n'
  const original =
    indent + 'if ' + left.text + ':' + eol + indent + '    if ' + right.text + ':' + eol + indent + '        '
  if (text.slice(start, block.startIndex) !== original) return
  const condition = right.type === 'boolean_operator' ? '(' + right.text + ')' : right.text
  const header = indent + 'if ' + left.text + ' and ' + condition + ':'
  if (header.length > 79 || /[\r\n]/.test(header)) return
  const body = outdent(text, block, indent + '    ')
  if (!body) return
  return {
    path,
    line: node.startPosition.row + 1,
    kind: 'simplify',
    risk: 'safe',
    rule: 'simplify.python-condition',
    title: 'Combine two nested guards',
    evidence: [
      'Neither guard has an alternative. The first test produces a Boolean and the second still runs only when it passes.',
    ],
    edits: [{ path, start, end: node.endIndex, replacement: header + eol + body }],
  }
}

/** Called only while a complete Python syntax tree is live. Avoid stubs,
 * source inspection, non-UTF-8 cookies and layout-sensitive text. */
export function concisePython(path: string, text: string, root: Node): Proposal[] {
  if (!/\.pyw?$/i.test(path) || root.hasError || sensitive.test(text)) return []
  for (const match of text.matchAll(/^[\t \uFEFF]*#.*?coding[=:][\t ]*([-\w.]+)/gim))
    if (!/^utf[-_]?8$/i.test(match[1])) return []
  const proposals: Proposal[] = []
  for (const node of root.descendantsOfType('if_statement')) {
    if (!node || node.endIndex - node.startIndex > 8192 || !inFunction(node)) continue
    const start = text.lastIndexOf('\n', node.startIndex - 1) + 1
    const indent = text.slice(start, node.startIndex)
    if (!/^(?:    ){1,24}$/.test(indent)) continue
    const previous = text.slice(text.lastIndexOf('\n', start - 2) + 1, start)
    if (/^\s*#/.test(previous)) continue
    const end = node.endIndex
    const source = text.slice(node.startIndex, end)
    if (source !== node.text || /[#\t\f]|'''|"""|\\\r?\n|\r(?!\n)|:=/.test(source)) continue
    // A single-quoted f-string can also span lines. Debug expressions retain
    // source whitespace as part of the resulting value.
    if (
      node
        .descendantsOfType(['string', 'decorated_definition'])
        .some((s) => s && (s.type === 'decorated_definition' || s.startPosition.row !== s.endPosition.row))
    )
      continue
    if (text[end] !== undefined && text[end] !== '\n' && !text.startsWith('\r\n', end)) continue
    const last = node.lastNamedChild
    const proposal =
      last?.type === 'else_clause'
        ? fallback(path, text, node, last, indent)
        : !field(node, 'alternative')
          ? nested(path, text, node, indent, start)
          : undefined
    if (proposal) proposals.push(proposal)
  }
  return proposals
}
