import type { Node } from 'web-tree-sitter'
import type { Proposal } from '../model.js'
import { field, named } from './syntax.js'

const retained =
  /@(?:keep|preserve|license|ts-|jsx|__PURE__)|shrink-ignore|\b(?:istanbul|c8|biome|prettier|eslint)[- ](?:ignore|disable)|\bdo not (?:modify|edit|remove|simplify)\b/i
const expressions = new Set([
  'array',
  'object',
  'parenthesized_expression',
  'identifier',
  'number',
  'string',
  'call_expression',
  'member_expression',
  'subscript_expression',
  'new_expression',
  'binary_expression',
  'unary_expression',
  'await_expression',
  'ternary_expression',
  'sequence_expression',
  'template_string',
  'true',
  'false',
  'null',
  'this',
])

/** Stick to single-expression arrows with a definite delimiter and simple
 * object properties. This pass never folds expressions or guesses purity. */
export function concise(path: string, text: string, node: Node): Proposal | undefined {
  const { startIndex: start, endIndex: end } = node
  if (end - start > 2048 || retained.test(text.slice(Math.max(start - 140, 0), end + 70))) return
  const line = node.startPosition.row + 1
  if (node.type === 'pair' && node.parent?.type === 'object') {
    const key = field(node, 'key'),
      value = field(node, 'value')
    if (
      !key ||
      !value ||
      key.type !== 'property_identifier' ||
      value.type !== 'identifier' ||
      key.text === '__proto__' ||
      key.text !== value.text ||
      !/^[a-zA-Z_$][\w$]*$/.test(value.text) ||
      !/^[ \t]*:[ \t]*$/.test(text.slice(key.endIndex, value.startIndex)) ||
      text.slice(start, end) !== node.text ||
      key.startIndex !== start ||
      value.endIndex !== end
    )
      return
    return {
      path,
      line,
      kind: 'simplify',
      risk: 'safe',
      name: key.text,
      rule: 'simplify.shorthand',
      title: 'Use object shorthand for ' + key.text,
      evidence: [
        'The literal key and the value identifier have identical spelling. The special __proto__ key is excluded.',
      ],
      edits: [{ path, start: key.endIndex, end, replacement: '' }],
    }
  }
  if (node.type !== 'arrow_function') return
  const body = field(node, 'body')
  if (
    !body ||
    body.type !== 'statement_block' ||
    body.endIndex !== end ||
    body.startPosition.row !== node.startPosition.row
  )
    return
  const statements = named(body)
  if (statements.length !== 1 || statements[0].type !== 'return_statement') return
  const values = named(statements[0])
  if (values.length !== 1) return
  const value = values[0]
  if (
    !expressions.has(value.type) ||
    value.startPosition.row !== value.endPosition.row ||
    value.text.length > 84 ||
    /[\r\n\u2028\u2029]|\/\*|\/\//.test(value.text)
  )
    return
  if (
    !/^\{\s*return[ \t]*$/.test(text.slice(body.startIndex, value.startIndex)) ||
    !/^\s*;?\s*\}$/.test(text.slice(value.endIndex, end)) ||
    (!/^\s*[,;)\]}]/.test(text.slice(end, end + 128)) &&
      !(text.length - end <= 128 && !text.slice(end).trim())) ||
    text.slice(value.startIndex, value.endIndex) !== value.text
  )
    return
  // Parenthesize sequences and object-leading expressions, including a member
  // access such as { x: 1 }.x. Preserve the ASI boundary after the original body.
  const raw = value.text
  // The initializer in a classic for loop is a NoIn grammar position.
  const replacement =
    value.type === 'sequence_expression' || raw.startsWith('{') || /\bin\b/.test(raw) ? '(' + raw + ')' : raw
  if (body.startPosition.column + replacement.length > 106 || replacement.length >= body.text.length) return
  return {
    path,
    line,
    kind: 'simplify',
    risk: 'safe',
    rule: 'simplify.concise-arrow',
    title: 'Return the expression directly from this arrow',
    evidence: [
      'One explicit return, a single-line expression and an unambiguous end delimiter. The expression is evaluated in the same function.',
    ],
    edits: [{ path, start: body.startIndex, end, replacement }],
  }
}
