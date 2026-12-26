import * as ts from 'typescript/ast'
import type { Edit, Proposal } from '../model.js'
import { hasModifier, importedNames, typeImport, walk } from '../semantic/declarations.js'
import { guarded, lineOf, removeStatement } from '../semantic/edits.js'
import { unreachableGroups } from '../semantic/graph.js'
import { isJsx, jsxNames } from '../semantic/jsx.js'
import { pureDeclaration } from './collect.js'
import type { Module } from './model.js'
import type { GraphExport } from './types.js'

const K = ts.SyntaxKind

interface Binding {
  file: Module
  name: string
  index?: number
  local?: Binding
  id?: ts.Identifier
  relay?: ts.ExportSpecifier
  private?: boolean
  typeImportIndex?: number
}

function declaration(statement: ts.Statement) {
  if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
    const id = statement.declarationList.declarations[0].name
    if (ts.isIdentifier(id)) return id
  }
  if (
    ts.isFunctionDeclaration(statement) ||
    ts.isClassDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement)
  )
    return statement.name
}

function editFor(binding: Binding, gone: Set<Binding>, marker: Map<Module, Binding | undefined>) {
  const { file, name, local, relay } = binding
  const parsed = file.parsed!
  const { source, path, bom } = parsed
  const index = binding.index!
  const statement = source.statements[index]
  let action: GraphExport['action'] = 'remove'
  let edit: Edit
  if (relay) {
    // Deleting a final member may leave a valid trailing comma. Taking
    // the following comma keeps neighboring removals disjoint.
    const comma = /^\s*,[ \t]*/.exec(source.text.slice(relay.end))
    edit = {
      path,
      start: bom + relay.getStart(source),
      end: bom + relay.end + (comma?.[0].length ?? 0),
      replacement: '',
    }
  } else if (local && gone.has(local)) {
    edit = removeStatement(parsed, index, marker.get(file) === binding ? 'export {};' : '')
  } else {
    if (!local?.id || !marker.has(file) || file.scope.declarations) return
    const text = statement.getText(source)
    const keyword = /^export\s+(?:default\s+)?/.exec(text)
    if (!keyword || (name === 'default' && !keyword[0].includes('default'))) return
    const start = bom + statement.getStart(source)
    edit = { path, start, end: start + keyword[0].length, replacement: '' }
    action = 'unexport'
  }
  if (!('start' in edit)) return
  const bytes =
    Buffer.byteLength(file.file.text!.slice(edit.start, edit.end)) - Buffer.byteLength(edit.replacement)
  if (bytes <= 0) return
  const line = lineOf(parsed, relay ?? statement)
  return { edit, item: { path, line, name, action, bytes } }
}

/** A local declaration and the name it exposes are different vertices.
 * A retained local use keeps the declaration, while a named import or a
 * public barrel keeps both. Re-exports depend on the name they forward. */
export function exportEdits(files: Module[], warnings: string[], factories: ReadonlySet<string>) {
  const graph = new Map<Binding, Set<Binding>>()
  const roots = new Set<Binding>()
  const byFile = new Map<Module, Map<string, Binding>>()
  const exported = new Map<ts.Statement, Binding>()
  function face(file: Module, name: string) {
    let names = byFile.get(file)
    if (!names) byFile.set(file, (names = new Map()))
    let binding = names.get(name)
    if (!binding) {
      binding = { file, name }
      graph.set(binding, new Set())
      names.set(name, binding)
    }
    return binding
  }

  const publicNames = new Set(files.filter((file) => file.open))
  for (const file of publicNames) for (const star of file.stars) publicNames.add(star)

  for (const file of files) {
    const parsed = file.parsed
    if (!parsed) continue
    const { source } = parsed
    const values = new Set<string>()
    const types = new Map<string, Binding>()
    const locals = new Map<string, Binding>()
    for (const [index, statement] of source.statements.entries()) {
      if (ts.isImportDeclaration(statement)) {
        const ids = importedNames(statement)
        for (const id of ids) if (!typeImport(id)) values.add(id.text)
        // A whole "import type" has no runtime effect. Link all of its
        // users so a cleanup never strands another retained declaration.
        if (
          statement.importClause?.phaseModifier === K.TypeKeyword &&
          !guarded(source, statement) &&
          !/\/[/*]/.test(statement.getText(source)) &&
          !publicNames.has(file)
        ) {
          const unit = { file, name: '', private: true, typeImportIndex: index }
          graph.set(unit, new Set())
          for (const id of ids) types.set(id.text, unit)
        }
        continue
      }
      const target = file.relays.get(statement.pos)
      if (
        target &&
        ts.isExportDeclaration(statement) &&
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause)
      ) {
        // TypeScript can elide the last re-export. Restrict rewrites to
        // providers whose initialization is known to be inert.
        const canRelay =
          !target.effects &&
          target.parsed?.source.statements.every(
            (s) => !ts.isImportDeclaration(s) && !(ts.isExportDeclaration(s) && s.moduleSpecifier),
          ) &&
          !guarded(source, statement) &&
          !/\/[/*]/.test(statement.getText(source))
        for (const spec of statement.exportClause.elements) {
          const binding = face(file, spec.name.text)
          if (binding.index !== undefined || !canRelay || !ts.isIdentifier(spec.name)) roots.add(binding)
          binding.index = index
          binding.relay = spec
          graph.get(binding)!.add(face(target, (spec.propertyName ?? spec.name).text))
        }
        continue
      }
      if (
        publicNames.has(file) ||
        (!hasModifier(statement, K.ExportKeyword) && !ts.isExportAssignment(statement)) ||
        !pureDeclaration(statement) ||
        guarded(source, statement)
      )
        continue
      const id = declaration(statement)
      const name =
        ts.isExportAssignment(statement) || hasModifier(statement, K.DefaultKeyword) ? 'default' : id?.text
      if (!name) continue
      const binding = face(file, name)
      if (binding.index !== undefined) {
        roots.add(binding)
        continue
      }
      const local: Binding = { file, name, private: true, id }
      graph.set(local, new Set())
      binding.index = index
      binding.local = local
      graph.get(binding)!.add(local)
      exported.set(statement, binding)
      if (id) {
        if (locals.has(id.text)) {
          roots.add(locals.get(id.text)!)
          roots.add(binding)
        }
        locals.set(id.text, binding)
      }
    }

    if (!source.statements.some((s) => exported.has(s))) continue
    let jsx = false
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) continue
      const owner = exported.get(statement)
      walk(statement, (node) => {
        if (isJsx(node)) {
          jsx = true
          if (owner) roots.add(owner)
        }
        if (!ts.isIdentifier(node)) return
        if (owner && values.has(node.text)) roots.add(owner)
        const dependency = types.get(node.text)
        if (dependency) {
          if (owner) graph.get(owner.local!)!.add(dependency)
          else roots.add(dependency)
        }
        const binding = locals.get(node.text)
        if (!binding || node === binding.local?.id) return
        if (declaration(statement) === node) roots.add(binding)
        else if (owner) graph.get(owner.local!)!.add(binding.local!)
        else roots.add(binding.local!)
      })
    }
    // Documentation and JSX factories may read names absent from the AST.
    if (locals.size || types.size) {
      for (const doc of source.text.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
        for (const [name] of doc[0].matchAll(/[\p{ID_Start}$_][\p{ID_Continue}$]*/gu)) {
          const binding = locals.get(name) ?? types.get(name)
          if (binding) roots.add(binding)
        }
      }
      if (jsx)
        for (const name of jsxNames(source.text, factories)) {
          const binding = locals.get(name) ?? types.get(name)
          if (binding) roots.add(binding)
        }
    }
  }

  for (const file of files) for (const name of file.used) roots.add(face(file, name))
  let stars = 0
  for (const [binding, dependencies] of graph) {
    if (binding.private) continue
    if (publicNames.has(binding.file)) roots.add(binding)
    if (binding.index !== undefined || binding.name === 'default') continue
    for (const star of binding.file.stars) {
      if (++stars > 250_000) {
        warnings.push('Graph withheld export edits because star re-exports exceeded the tracing budget.')
        return { items: [], proposals: [] }
      }
      dependencies.add(face(star, binding.name))
    }
  }

  const groups = unreachableGroups(graph, roots)
  const gone = new Set(groups.flat())
  // Keep a permanent module boundary even if every proposed edit is selected.
  const marker = new Map<Module, Binding | undefined>()
  for (const file of files) {
    const statements = file.parsed?.source.statements
    if (!statements) continue
    const stable = statements.some(
      (s) =>
        ts.isExportDeclaration(s) ||
        (ts.isImportDeclaration(s) && !s.importClause) ||
        ((hasModifier(s, K.ExportKeyword) || ts.isExportAssignment(s)) && !gone.has(exported.get(s)!)),
    )
    if (stable) marker.set(file, undefined)
    else {
      const first = statements.map((s) => exported.get(s)).find((b) => b && gone.has(b.local!))
      if (first) marker.set(file, first)
    }
  }

  const items: GraphExport[] = []
  const proposals: Proposal[] = []
  for (const group of groups) {
    const visible = group.filter((binding) => binding.index !== undefined)
    if (!visible.length) continue
    const changes = visible.map((binding) => editFor(binding, gone, marker))
    const valid = changes.filter((item) => item !== undefined)
    if (valid.length !== changes.length) continue
    const edits: Edit[] = valid.map((c) => c.edit)
    for (const unit of group) {
      if (unit.typeImportIndex === undefined) continue
      const owner = valid.find(({ item }) => item.path === unit.file.path && item.action === 'remove')
      if (!owner) continue
      const edit = removeStatement(unit.file.parsed!, unit.typeImportIndex)
      if (!('start' in edit)) continue
      edits.push(edit)
      owner.item.bytes +=
        Buffer.byteLength(unit.file.file.text!.slice(edit.start, edit.end)) -
        Buffer.byteLength(edit.replacement)
    }
    const [first, ...related] = valid.map(({ item }) => ({
      path: item.path,
      line: item.line,
      name: item.name,
    }))
    const local = valid.some(({ item }) => item.action === 'unexport')
    const evidence = [
      'No traced importer, namespace or public entry needs this export.',
      ...(edits.length > valid.length
        ? ['Remove type-only imports used exclusively by the removed declarations.']
        : []),
      ...(local ? ['Retain the declaration for local references and remove only its export modifier.'] : []),
      ...(related.length
        ? ['Edit linked declarations and re-exports together to avoid dangling references.']
        : []),
    ]
    proposals.push({
      ...first,
      ...(related.length ? { related } : {}),
      rule: 'graph.unused-export',
      kind: 'code',
      risk: 'safe',
      title:
        (valid.length > 1
          ? 'Prune linked exports including '
          : local
            ? 'Make local: '
            : 'Remove unused export: ') + first.name,
      edits,
      evidence,
    })
    items.push(...valid.map((c) => c.item))
  }
  return { items, proposals }
}
