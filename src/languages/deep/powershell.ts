import type { Node, Tree } from 'web-tree-sitter'
import type { Declaration } from '../declarations.js'
import type { SourceLanguage } from '../registry.js'

const ordinary = /^(?:(private|script|local|global):)?([a-z_]\w*(?:-\w+)*)$/i
const hook =
  /^_?(?:main|init|setup|cleanup|prompt|tabexpansion2?|psconsolehostreadline|out-default|out-host|out-string|get-help|get-history)$/i

/** Preserve the definition's range, but track the unqualified callable name. */
export function* powershellDeclarations(root: Node): Generator<Declaration> {
  for (const node of root.descendantsOfType('function_statement')) {
    if (node?.firstChild?.type !== 'function') continue
    const token = node.firstNamedChild
    if (token?.type !== 'function_name') continue
    const name = ordinary.exec(token.text)?.[2]
    if (!name || name === '_' || hook.test(name)) continue
    yield { node, name, end: node.endIndex, kind: 'function' }
  }
}

// These mechanisms can identify a command without ever spelling its name.
const dynamic =
  /[&\x60]|\$\?|(?:^|[\s;({|])\.\s|\b(?:function|alias):|\b(?:scriptblock|invoke-expression|iex|invoke-command|icm|get-command|gcm|get-pscallstack|executioncontext|myinvocation|invokecommand|invokescript|pscmdlet|cmdletbinding|dynamicparam|export-modulemember|import-module|ipmo|new-module|using\s+module|add-type|set-psbreakpoint|(?:get|new|set|remove|import|export)-alias|sal|nal|gal|register-\w+|trap)\b|#requires\b|\.\s*(?:invoke|getcommand|create)\s*\(/im

export function psDynamic(language: SourceLanguage, text: string): boolean {
  return language === 'powershell' && dynamic.test(text)
}

const special = [
  'script_block_expression',
  'named_block_list',
  'command_invokation_operator',
  'command_name_expr',
  'invokation_expression',
  'script_parameter_default',
  'attribute_name',
  'class_statement',
  'trap_statement',
]
const scopes = new WeakMap<Tree, Set<string> | null>()

/** Accept a plain script ending in a literal command. Store strings only,
 * since syntax nodes stop being usable when the parser releases the tree. */
function commands(root: Node, list: Node, text: string) {
  const cached = scopes.get(root.tree)
  if (cached !== undefined) return cached
  scopes.set(root.tree, null)
  if (dynamic.test(text) || root.descendantsOfType(special).length) return
  let final = list.lastNamedChild
  while (final?.type === 'comment') final = final.previousNamedSibling
  if (final?.type !== 'pipeline' || final.firstNamedChild?.firstNamedChild?.type !== 'command') return
  const functions = new Set<string>()
  for (const statement of root.descendantsOfType('function_statement')) {
    const match = ordinary.exec(statement?.firstNamedChild?.text ?? '')
    if (!match || statement?.firstChild?.type !== 'function' || statement.parent?.parent?.type !== 'program')
      return
    functions.add(match[2].toLowerCase())
  }
  const names = new Set<string>()
  for (const command of root.descendantsOfType('command')) {
    const token = command?.childForFieldName('command_name')
    if (token?.type !== 'command_name' || !ordinary.test(token.text)) return
    const name = token.text.toLowerCase()
    // Unknown bare command names can be aliases, including built-in aliases.
    if (!name.includes('-') && !functions.has(name)) return
    names.add(name)
  }
  scopes.set(root.tree, names)
  return names
}

export function psPolicy(
  language: SourceLanguage,
  decl: Declaration,
  text: string,
  path: string,
): string | undefined {
  if (
    language !== 'powershell' ||
    !/\.ps1$/i.test(path) ||
    /(?:^|\/)(?:[^/]*profile|[^/]*\.tests|[^/]*\.format|install|uninstall|init|prompt)\.ps1$|(?:^|\/)(?:modules?|hooks?|completions?|profiles?)(?:\/|$)/i.test(
      path,
    )
  )
    return
  const { node, name } = decl
  const list = node.parent
  const root = list?.parent
  if (
    decl.kind !== 'function' ||
    decl.end !== node.endIndex ||
    node.type !== 'function_statement' ||
    node.firstChild?.type !== 'function' ||
    list?.type !== 'statement_list' ||
    root?.type !== 'program' ||
    root.hasError ||
    hook.test(name)
  )
    return
  // Leading help comments may belong to the program rather than the list.
  // PowerShell associates comment-based help across a single blank line.
  const previous = node.previousNamedSibling ?? list.previousNamedSibling
  if (
    previous?.type === 'comment' &&
    previous.endPosition.row + 2 >= node.startPosition.row &&
    !previous.text.startsWith('#!')
  )
    return
  const binding = ordinary.exec(node.firstNamedChild?.text ?? '')
  if (!binding || binding[2] !== name) return
  const scope = binding[1]?.toLowerCase()
  if (scope ? scope !== 'private' : !/^_[A-Za-z]/.test(name)) return
  const used = commands(root, list, text)
  // PowerShell can resolve a noun-only invocation by trying Get-<noun>.
  if (!used || (/^Get-/i.test(name) && used.has(name.slice(4).toLowerCase()))) return
  return scope
    ? 'A private-scoped function in a standalone PowerShell script has no detected dynamic dispatch.'
    : 'An underscore-prefixed script helper has no detected aliases, exports or dynamic dispatch.'
}
