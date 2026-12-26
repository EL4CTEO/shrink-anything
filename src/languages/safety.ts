import type { Node } from 'web-tree-sitter'
import type { Project } from '../model.js'
import type { Declaration } from './declarations.js'
import { languageFor, type SourceLanguage } from './registry.js'

/** These constructs can manufacture references absent from the source text. */
const dynamic: Partial<Record<SourceLanguage, RegExp>> = {
  python:
    /\b(?:getattr|setattr|delattr|hasattr|globals|locals|vars|eval|exec|__getattr__|__getattribute__|__import__|import_module|getmembers(?:_static)?|getattr_static|attrgetter|methodcaller|currentframe|__dict__|__globals__|f_globals|f_locals)\b|\bdir\s*\(/,
  rust: /\b(?:include|paste|concat_idents)\s*!/,
  go: /\/\/go:linkname\b|\/\/export\b/,
}

/** Keep protected files in this pass. Tests and excluded callers provide evidence. */
export function uncertainty(project: Project): Map<SourceLanguage, string> {
  const reasons = new Map<SourceLanguage, string>()
  for (const file of project.files) {
    const language = languageFor(file.path)
    if (!language || reasons.has(language)) continue
    if (file.text === null) {
      reasons.set(language, 'An unreadable source file could contain references.')
    } else if (dynamic[language]?.test(language === 'python' ? file.text.normalize('NFKC') : file.text)) {
      reasons.set(language, 'Dynamic lookup or generated symbols can hide references in this project.')
    }
  }
  return reasons
}

function previousAttribute(node: Node): Node | null {
  let prev = node.previousNamedSibling
  while (prev && prev.type.endsWith('comment')) prev = prev.previousNamedSibling
  return prev?.type === 'attribute_item' ? prev : null
}

/** Only positive test predicates exclude production code. In particular,
 * cfg(any(test, feature = "...")) and cfg_attr(test, ...) can ship. */
function rustTestAttribute(attr: Node): boolean {
  // The Rust grammar can parse the first #![...] as a shebang.
  if (attr.type === 'shebang') {
    const cfg = /^#!\[\s*cfg\s*\((.*)\)\s*\]/.exec(attr.text)?.[1]?.trim()
    if (!cfg) return false
    if (/^test\s*,?$/.test(cfg)) return true
    const all = /^all\s*\((.*)\)\s*,?$/.exec(cfg)?.[1]?.replace(/"[^"\\]*"/g, '""')
    return !!all && /^[\w\s,="]+$/.test(all) && all.split(',').some((part) => part.trim() === 'test')
  }
  const attribute = attr.namedChildren.find((child) => child?.type === 'attribute')
  const name = attribute?.firstNamedChild?.text
  if (!name) return false
  if (/(?:^|::\s*)(?:test|bench|rstest|fixture|test_case|quickcheck)$/.test(name)) return true
  if (name !== 'cfg') return false
  const args = attribute?.childForFieldName('arguments')
  const terms = args?.namedChildren.filter((child) => child && !child.type.endsWith('comment'))
  if (!terms?.length) return false
  if (terms.length === 1) return terms[0]?.text === 'test'
  const all = terms[1]
  if (terms.length !== 2 || terms[0]?.text !== 'all' || all?.type !== 'token_tree') return false
  const tokens = all.children.filter((child) => child && !child.type.endsWith('comment'))
  return tokens.some(
    (term, i) =>
      term?.type === 'identifier' &&
      term.text === 'test' &&
      [',', '('].includes(tokens[i - 1]?.type ?? '') &&
      [',', ')'].includes(tokens[i + 1]?.type ?? ''),
  )
}

/** Inner attributes apply to the whole module. Leave unfamiliar ones for
 * review even when no individual function has an attribute of its own. */
export function rustScope(scope: Node): 'test' | 'attributed' | undefined {
  let attributed = false
  for (let attr = scope.firstNamedChild; attr; attr = attr.nextNamedSibling) {
    if (attr.type.endsWith('comment')) continue
    if (attr.type !== 'inner_attribute_item' && attr.type !== 'shebang') break
    if (rustTestAttribute(attr)) return 'test'
    attributed = true
  }
  return attributed ? 'attributed' : undefined
}

export function rustTest(node: Node): boolean {
  for (let item: Node | null = node; item; item = item.parent) {
    if (item.type === 'mod_item' && item.childForFieldName('name')?.text === 'tests') return true
    if (item.type === 'declaration_list' && rustScope(item) === 'test') return true
    if (!item.type.endsWith('_item')) continue
    for (let attr = previousAttribute(item); attr; attr = previousAttribute(attr)) {
      if (rustTestAttribute(attr)) return true
    }
  }
  return false
}

function plainPythonSignature(node: Node): boolean {
  // Default values and eager annotations execute at definition time.
  if (node.childForFieldName('type_parameters')) return false
  const params = node.childForFieldName('parameters')
  if (!params) return false
  for (const param of params.namedChildren) {
    if (!param) return false
    const value = param.childForFieldName('value')
    if (
      value &&
      !['integer', 'float', 'true', 'false', 'none'].includes(value.type) &&
      !(value.type === 'string' && /^["']/.test(value.text))
    )
      return false
    const annotation = param.childForFieldName('type')
    if (annotation && !simpleAnnotation(annotation)) return false
  }
  const result = node.childForFieldName('return_type')
  return !result || simpleAnnotation(result)
}

function simpleAnnotation(annotation: Node): boolean {
  return /^(?:int|float|str|bytes|bool|None|list|dict|set|tuple|object)$/.test(annotation.text)
}

function pythonModuleGuard(text: string): string | undefined {
  // Even a later encoding cookie could become active after earlier lines go.
  for (const match of text.matchAll(/^[\t \uFEFF]*#.*?coding[=:][\t ]*([-\w.]+)/gim)) {
    if (!/^utf[-_]?8$/i.test(match[1])) {
      return 'The declared source encoding may differ from the UTF-8 snapshot.'
    }
  }
  if (/\b__all__\b/.test(text.normalize('NFKC')))
    return 'The module defines an export list that may be built dynamically.'
}

function followedByString(node: Node): boolean {
  let next = node.nextNamedSibling
  while (next?.type === 'comment') next = next.nextNamedSibling
  if (next?.type !== 'expression_statement') return false
  let expr = next.firstNamedChild
  while (expr?.type === 'parenthesized_expression') expr = expr.firstNamedChild
  return expr?.type === 'string' || expr?.type === 'concatenated_string'
}

type Decision = { review: string } | { safe: string } | { skip: true }

export function filePolicy(language: SourceLanguage, root: Node, path: string, text: string) {
  const rustGuard = language === 'rust' && rustScope(root)
  const imports = language === 'go' ? root.descendantsOfType('import_spec') : []
  const dotImport = imports.some((n) => n?.childForFieldName('name')?.type === 'dot')
  const moduleGuard = language === 'python' ? pythonModuleGuard(text) : undefined

  return ({ node, name, kind }: Declaration): Decision => {
    if (language === 'rust' && (rustGuard === 'test' || rustTest(node))) return { skip: true }
    if (kind !== 'function') {
      return {
        review: 'Members, types and constants may participate in external contracts or initialization.',
      }
    }
    if (language === 'python') {
      if (node.parent?.type === 'decorated_definition') {
        return { review: 'Decorators may register or execute this function at import time.' }
      }
      if (!name.startsWith('_'))
        return { review: 'Public Python functions can be imported by external callers.' }
      if (node.parent?.type !== 'module' || /(?:^|\/)__(?:init|main)__\.pyw?$/i.test(path)) {
        return { review: 'Nested functions and package entry points can be used implicitly.' }
      }
      if (moduleGuard) return { review: moduleGuard }
      if (!plainPythonSignature(node))
        return { review: 'Defaults or annotations may execute at import time.' }
      if (followedByString(node)) return { review: 'Removal could promote a string to the module docstring.' }
      return {
        safe: 'Leading underscores indicate private module functions. No decorators or computed signature expressions detected.',
      }
    }
    if (language === 'rust') {
      if (
        node.parent?.type !== 'source_file' ||
        node.namedChildren.some((n) => n?.type === 'visibility_modifier')
      ) {
        return { review: 'Visible or nested Rust items may be part of a module or trait contract.' }
      }
      if (rustGuard || previousAttribute(node) || node.descendantsOfType('extern_modifier').length) {
        return { review: 'Attributes or an external ABI may expose or register this symbol.' }
      }
      // Rust items can affect other code even inside a never-called function.
      // An impl, for example, participates in trait selection crate-wide.
      if (
        node.descendantsOfType([
          'attribute_item',
          'inner_attribute_item',
          'impl_item',
          'mod_item',
          'foreign_mod_item',
          'macro_invocation',
        ]).length
      ) {
        return { review: 'Nested items or macro expansion can affect registration and trait resolution.' }
      }
      return {
        safe: 'The selected file-scope code has no visibility modifier, attributes, macro calls or external ABI.',
      }
    }
    if (language === 'go') {
      if (/^\p{Lu}/u.test(name)) return { review: 'Exported Go functions may be called outside this module.' }
      // Independently removable functions may together be an import's last users.
      if (
        dotImport ||
        (imports.length && node.descendantsOfType(['selector_expression', 'qualified_type']).length)
      ) {
        return {
          review: 'Removing this function could leave an unused import and invalidate the Go package.',
        }
      }
      return {
        safe: 'No exports, method receivers or possible import dependencies detected in the selected code.',
      }
    }
    return { review: 'External callers, implicit dispatch and registration require manual review.' }
  }
}

export interface Range {
  start: number
  end: number
}

/** Expand only to complete lines, preserving a leading BOM and surrounding trivia. */
export function removableRange(text: string, node: Node, stop = node.endIndex): Range | undefined {
  const start = Math.max(
    text.charCodeAt(0) === 0xfeff ? 1 : 0,
    text.lastIndexOf('\n', node.startIndex - 1) + 1,
  )
  const newline = text.indexOf('\n', stop)
  const end = newline < 0 ? text.length : newline + 1
  if (
    !/^[\t ]*$/.test(text.slice(start, node.startIndex)) ||
    !/^[\t ]*(?:\r?\n)?$/.test(text.slice(stop, end))
  )
    return
  const previous = node.previousNamedSibling
  if (node.type === 'function_item') {
    for (let comment = previous; comment?.type.endsWith('comment'); comment = comment.previousNamedSibling) {
      if (comment.text.startsWith('///') || comment.text.startsWith('/**')) return
    }
  }
  if (
    previous?.type.endsWith('comment') &&
    previous.endPosition.row + 1 >= node.startPosition.row &&
    !/^#(?:!|.*coding[=:])/.test(previous.text)
  )
    return
  if (node.descendantsOfType(['comment', 'block_comment', 'line_comment']).length) return
  if (stop > node.endIndex && /\/\/|\/\*/.test(text.slice(node.endIndex, stop))) return
  return { start, end }
}
