import type { Node } from 'web-tree-sitter'
import type { Proposal, SourceFile } from '../../model.js'
import { languages, type SourceLanguage } from '../registry.js'

interface Binding {
  name: string
  line: number
  implicit?: boolean
  possibleTrait?: boolean
}

type Bind = (binding: Binding, ignore?: boolean) => void
const lineOf = (node: Node) => node.startPosition.row + 1
const words = /[_\p{ID_Start}][_\p{ID_Continue}]*/gu
const dynamicPython = new Set(['globals', 'locals', 'vars', 'exec', 'eval', '__getattr__', '__dir__'])

function pythonBindings(statement: Node, bind: Bind) {
  for (const part of statement.childrenForFieldName('name')) {
    if (!part) continue
    const alias = part.childForFieldName('alias')
    const path = part.childForFieldName('name') ?? part
    // import a.b binds a, while import a.b as c binds c.
    const local = alias ?? path.firstNamedChild
    if (!local || local.type !== 'identifier') continue
    const name = local.text
    // Explicit same-name aliases conventionally declare a re-export.
    bind({ name, line: lineOf(local) }, !!alias && path.text === name)
  }
}

function goBindings(statement: Node, bind: Bind) {
  for (const spec of statement.descendantsOfType('import_spec')) {
    if (!spec) continue
    const alias = spec.childForFieldName('name')
    const path = spec.childForFieldName('path')?.text.slice(1, -1)
    if (!path || path === 'C' || path.includes('\\')) continue
    if (alias) {
      if (alias.type === 'package_identifier') bind({ name: alias.text, line: lineOf(spec) })
      continue
    }
    // The true package name comes from the dependency's package clause.
    // Avoid guessing from domains, version suffixes and non-identifier paths.
    if (!/^[a-z][a-z0-9]*(?:\/[a-z][a-z0-9]*)*$/.test(path) || /\/v\d+$/.test(path)) continue
    bind({ name: path.split('/').at(-1)!, line: lineOf(spec), implicit: true })
  }
}

// A method may resolve through an imported trait without naming it. Retain
// unknown capitalized imports in that case, except for known concrete types.
const concrete =
  /^(?:::)?std::(?:collections::(?:HashMap|HashSet|BTreeMap|BTreeSet|VecDeque|BinaryHeap|LinkedList)|path::(?:Path|PathBuf)|fs::File|sync::(?:Arc|Mutex|RwLock)|rc::Rc)$/

function rustBindings(statement: Node, bind: Bind, references: Set<string>) {
  const argument = statement.childForFieldName('argument')
  if (!argument) return
  const stack: { node: Node; prefix?: string }[] = [{ node: argument }]
  while (stack.length) {
    const { node, prefix } = stack.pop()!
    if (node.type === 'use_list') {
      for (const child of node.namedChildren.reverse()) if (child) stack.push({ node: child, prefix })
      continue
    }
    const alias = node.childForFieldName('alias')
    const path =
      alias || node.type === 'scoped_use_list' || node.type === 'use_wildcard'
        ? (node.childForFieldName('path') ?? node.firstNamedChild)
        : node
    if (!path) continue
    // A previous use can be the root of a later path, even a glob import.
    let head = path
    while (head.type === 'scoped_identifier') {
      const next = head.childForFieldName('path')
      if (!next) break
      head = next
    }
    if (!prefix && head.type === 'identifier' && (head !== node || alias)) {
      references.add(head.text.replace(/^r#/, ''))
    }
    const leaf = path.childForFieldName('name') ?? path
    const qualified = prefix ? prefix + '::' + path.text : path.text
    if (node.type === 'scoped_use_list') {
      const list = node.childForFieldName('list')
      if (list) stack.push({ node: list, prefix: qualified })
      continue
    }
    if (node.type === 'use_wildcard' || !['identifier', 'self'].includes(leaf.type)) continue
    const imported = leaf.type === 'self' ? prefix?.split('::').at(-1) : leaf.text
    if (!imported) continue
    const name = alias?.text ?? imported
    bind({
      name,
      line: lineOf(alias ?? leaf),
      possibleTrait: /^\p{Lu}/u.test(imported) && !concrete.test(qualified),
    })
  }
}

function staticExports(identifier: Node, references: Set<string>): boolean {
  const assignment = identifier.parent
  if (assignment?.type !== 'assignment' || assignment.childForFieldName('left')?.id !== identifier.id)
    return false
  const value = assignment.childForFieldName('right')
  if (!value || !['list', 'tuple', 'set'].includes(value.type)) return false
  for (const item of value.namedChildren) {
    if (!item || item.type === 'comment') continue
    if (item.type !== 'string' || item.text.includes('\\') || item.descendantsOfType('interpolation').length)
      return false
    for (const match of item.text.matchAll(words)) references.add(match[0].normalize('NFKC'))
  }
  return true
}

function rustDispatch(node: Node) {
  if (node.type === 'field_expression') return true
  if (node.type !== 'scoped_identifier') return false
  const path = node.childForFieldName('path')
  return (
    path?.type === 'primitive_type' ||
    path?.type === 'generic_type' ||
    (path?.type === 'identifier' && /^\p{Lu}/u.test(path.text))
  )
}

const caution = {
  python: 'Check module initialization, registration, runtime lookup and consumers outside this module.',
  rust: 'Check trait resolution, macro expansion, feature flags and child modules before changing this use.',
  go: 'Check the package declaration, build constraints and initialization effects before changing this import.',
}

/** Review top-level bindings only. A second declaration or shadow counts as
 * uncertainty, even when it occurs in a nested scope. Never propose edits. */
export function imports(language: SourceLanguage, file: SourceFile, root: Node): Proposal[] {
  if (language !== 'python' && language !== 'rust' && language !== 'go') return []
  if (!file.text || file.protected || root.hasError || file.ext === '.pyi') return []
  if (language === 'python' && /(?:^|\/)__init__\.pyw?$/i.test(file.path)) return []

  const normalize = (name: string) =>
    language === 'python' ? name.normalize('NFKC') : name.replace(/^r#/, '')
  const candidates = new Map<string, Binding>()
  const references = new Set<string>()
  const bind: Bind = (binding, ignore) => {
    const key = normalize(binding.name)
    if (key === '_' || ignore || candidates.has(key)) references.add(key)
    else candidates.set(key, binding)
  }
  const pending: Node[] = []
  const roots = root.namedChildren.filter((child) => child !== null)
  for (let i = 0; i < roots.length; i++) {
    const node = roots[i]
    if (language === 'python' && ['import_statement', 'import_from_statement'].includes(node.type)) {
      const trailing = roots[i + 1]
      const note =
        trailing?.type === 'comment' && trailing.startPosition.row === node.endPosition.row
          ? trailing.text
          : ''
      const ignored = /#\s*(?:noqa|pylint:|type:\s*ignore|isort:\s*skip)|side[- ]effects?|registration/i.test(
        node.text + note,
      )
      pythonBindings(node, (binding, skip) => bind(binding, ignored || skip))
    } else if (language === 'go' && node.type === 'import_declaration') {
      goBindings(node, bind)
    } else if (language === 'rust' && node.type === 'use_declaration') {
      let prev = i - 1
      while (prev >= 0 && ['line_comment', 'block_comment'].includes(roots[prev].type)) prev--
      if (
        roots[prev]?.type === 'attribute_item' ||
        node.namedChildren.some((n) => n?.type === 'visibility_modifier')
      ) {
        pending.push(node)
      } else rustBindings(node, bind, references)
    } else pending.push(node)
  }
  if (!candidates.size) return []

  let dispatch = false
  while (pending.length) {
    const node = pending.pop()!
    const type = node.type
    if (
      type === 'identifier' ||
      type === 'type_identifier' ||
      type === 'package_identifier' ||
      type === 'shorthand_field_identifier'
    ) {
      const key = normalize(node.text)
      if (language === 'python') {
        if (dynamicPython.has(key)) return []
        if (key === '__all__' && !staticExports(node, references)) return []
      }
      references.add(key)
      continue
    } else if (
      language === 'python' &&
      (type === 'type' || (type === 'comment' && /^#\s*type:/.test(node.text)))
    ) {
      // Forward references may be strings inside a type annotation.
      for (const match of node.text.matchAll(words)) references.add(normalize(match[0]))
      continue
    } else if (language === 'rust' && rustDispatch(node)) {
      dispatch = true
    } else if (language === 'rust' && type === 'macro_invocation') {
      if (/^(?:include|include_str|include_bytes)$/.test(node.childForFieldName('macro')?.text ?? ''))
        return []
      for (const match of node.text.matchAll(/\{\s*([_\p{ID_Start}][_\p{ID_Continue}]*)/gu))
        references.add(match[1])
    } else if (language === 'rust' && type === 'inner_attribute_item' && /cfg|unused|allow/.test(node.text)) {
      return []
    }
    for (const child of node.namedChildren) if (child) pending.push(child)
  }
  const result: Proposal[] = []
  for (const [key, { name, line, implicit, possibleTrait }] of candidates) {
    if (references.has(key) || (dispatch && possibleTrait)) continue
    result.push({
      path: file.path,
      line,
      name,
      kind: 'code',
      rule: language + '.unused-import',
      risk: 'review',
      bytes: 0,
      title: 'Possibly unused ' + languages[language].name + ' import ' + name,
      evidence: [
        implicit
          ? 'No reference to the package name inferred from the last import path segment in this file.'
          : 'No matching identifier outside this top-level import was found in the file.',
        caution[language],
      ],
    })
  }
  return result
}
