import { hash } from 'node:crypto'
import type { Node } from 'web-tree-sitter'
import { blocks, field, functions, identifier, named, parameters } from './syntax.js'

type Names = Map<string, number>
const scopes = new Set([...functions, ...blocks, 'for_in_statement', 'for_statement'])

/** Only normalize bindings with a clear declaration. An unresolved name remains literal. */
function bindings(node: Node, language: string): (Node | null)[] {
  if (functions.includes(node.type)) return parameters(node).map(identifier)
  if (node.type === 'for_in_statement' && field(node, 'kind')) return [field(node, 'left')]
  if (node.type === 'for_statement') {
    if (language === 'python') return [field(node, 'left')]
    const init = field(node, 'initializer')
    if (init?.type === 'lexical_declaration') return named(init).map((decl) => field(decl, 'name'))
  }
  const declarations: (Node | null)[] = []
  if (!blocks.has(node.type)) return declarations
  for (const statement of named(node)) {
    if (statement.type === 'lexical_declaration' || statement.type === 'variable_declaration') {
      for (const decl of named(statement)) declarations.push(field(decl, 'name'))
    }
    if (language === 'python' && statement.type === 'expression_statement') {
      const assign = statement.firstNamedChild
      if (assign?.type === 'assignment') declarations.push(field(assign, 'left'))
    }
  }
  return declarations
}

const trivia = new Set([';', 'comment', 'line_comment', 'block_comment'])
const punctuation = new Set(['(', ')', '[', ']', '{', '}', ',', '.', ':'])
const verbatim = /string|regex|char_literal|jsx_text|^class_definition$/

/**
 * Serialize syntax boundaries as well as tokens. This distinguishes e.g. a JS
 * newline after return and a different Python indentation, even when the words
 * on the page match. Literal text is opaque, including embedded whitespace.
 */
export function fingerprint(
  fn: Node,
  body: Node,
  language: string,
  word?: (type: string, value: string | number) => number,
) {
  // An assignment to a global or nonlocal is not evidence of a local binding.
  const rename = language === 'ecma' || (language === 'python' && !/\b(?:global|nonlocal)\b/.test(body.text))
  const tokens: (number | string | null)[] = [language, parameters(fn).length]
  const originals: string[] = []
  const sequence: number[] = []
  let meaningful = 0
  let next = 0
  let tooDeep = false

  function scope(node: Node, outer: Names): Names {
    if (!rename) return outer
    const names = bindings(node, language)
    if (!names.length) return outer
    const local = new Map(outer)
    for (const name of names) {
      // Python assigns to an existing parameter instead of shadowing it.
      if (
        name?.type === 'identifier' &&
        !(language === 'python' && !functions.includes(node.type) && local.has(name.text))
      )
        local.set(name.text, next)
      next++
    }
    return local
  }

  function visit(node: Node, names: Names, depth: number, preserve = false) {
    if (depth > 128) tooDeep = true
    if (tooDeep || node.isExtra) return
    const type = node.type
    if (trivia.has(type)) return
    tokens.push(type)
    if (!node.childCount || verbatim.test(type)) {
      if (!punctuation.has(type)) meaningful++
      const text = node.text
      const slot = type === 'identifier' && !preserve ? names.get(text) : undefined
      tokens.push(slot ?? text)
      if (word && !punctuation.has(type) && sequence.length <= 2048) sequence.push(word(type, slot ?? text))
      if (slot !== undefined) originals.push(text)
      return
    }
    tokens.push(null)
    const inner = scopes.has(type) ? scope(node, names) : names
    // In Python these look like identifiers but are externally visible names.
    const key =
      type === 'attribute'
        ? field(node, 'attribute')
        : type === 'keyword_argument'
          ? field(node, 'name')
          : null
    for (const child of node.children) {
      if (child) visit(child, inner, depth + 1, child.id === key?.id)
    }
    tokens.push(null)
  }

  visit(body, scope(fn, new Map()), 0)
  const multiple = blocks.has(body.type) && named(body).length > 1
  if (tooDeep || meaningful < (multiple ? 8 : 14)) return null
  return {
    sequence,
    key: hash('sha256', JSON.stringify(tokens), 'base64url'),
    spelling: hash('sha256', JSON.stringify(originals), 'base64url'),
    meaningful,
  }
}
