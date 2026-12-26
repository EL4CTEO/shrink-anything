import * as ts from 'typescript/ast'
import type { Checker } from 'typescript/async'
import type { Proposal } from '../model.js'
import { importedNames, moduleBoundary, privateNames, typeImport, walk } from './declarations.js'
import { guarded, lineOf, removeStatement, type ModuleFile } from './edits.js'
import { unreachableGroups } from './graph.js'
import { importFinding } from './imports.js'
import { isJsx, jsxNames } from './jsx.js'

interface Unit {
  index: number
  names: ts.Identifier[]
  statement: ts.Statement
  touchesValueImport: boolean
  jsx?: boolean
}

/** A missing symbol on an untyped receiver is not a reason to retain a
 * same-named local. Only the receiver can be a lexical read. Similarly,
 * export aliases and direct re-exports name a public key or another module. */
function nonLocalName(id: ts.Identifier): boolean {
  const parent = id.parent
  if (ts.isExportSpecifier(parent)) {
    const declaration = parent.parent.parent
    return (
      ts.isExportDeclaration(declaration) &&
      (!!declaration.moduleSpecifier || (parent.propertyName ?? parent.name) !== id)
    )
  }
  if (ts.isQualifiedName(parent)) {
    if (parent.right === id) return true
    // Both names in import("./types").Models.User belong to ./types.
    let qualifier = parent
    while (ts.isQualifiedName(qualifier.parent)) qualifier = qualifier.parent
    return ts.isImportTypeNode(qualifier.parent) && qualifier.parent.qualifier === qualifier
  }
  return (
    (ts.isPropertyAccessExpression(parent) && parent.name === id) ||
    ((ts.isPropertyAssignment(parent) ||
      ts.isPropertySignatureDeclaration(parent) ||
      ts.isMethodSignatureDeclaration(parent)) &&
      parent.name === id) ||
    (ts.isImportTypeNode(parent) && parent.qualifier === id) ||
    ((ts.isBindingElement(parent) || ts.isImportSpecifier(parent)) && parent.propertyName === id)
  )
}

/** When every occurrence outside the declaration is a lexical read, the
 * name has no shadowing declaration in this module. Only use this shortcut
 * to retain bindings. Unclear syntax, including property keys, falls back
 * to the checker, as does each potential deletion. */
function directRead(id: ts.Identifier, statement: ts.Statement): boolean {
  const parent = id.parent
  if (id.text === 'arguments') return false
  if (ts.isQualifiedName(parent)) return ts.isImportDeclaration(statement)
  if (ts.isTypeReferenceNode(parent))
    return (
      ts.isImportDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement)
    )
  if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) return false
  return (
    ts.isCallOrNewExpression(parent) ||
    ts.isBinaryExpression(parent) ||
    ts.isAsExpression(parent) ||
    ts.isNonNullExpression(parent) ||
    ts.isPostfixUnaryExpression(parent) ||
    ts.isPrefixUnaryExpression(parent) ||
    ts.isConditionalExpression(parent) ||
    ts.isReturnStatement(parent) ||
    ts.isTypeQueryNode(parent) ||
    ts.isJsxExpression(parent) ||
    ts.isElementAccessExpression(parent) ||
    ts.isArrayLiteralExpression(parent) ||
    ts.isShorthandPropertyAssignment(parent) ||
    (ts.isPropertyAccessExpression(parent) && parent.expression === id) ||
    ((ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent)) && parent.initializer === id) ||
    ((ts.isJsxOpeningLikeElement(parent) || ts.isJsxClosingElement(parent)) && /^[A-Z]/.test(id.text))
  )
}

function privateFinding(file: ModuleFile, group: Unit[]): Proposal {
  const related = group.flatMap((unit) =>
    unit.names.map((id) => ({
      path: file.path,
      line: lineOf(file, id),
      name: id.text,
    })),
  )
  const names = related.map((item) => item.name)
  const titleNames = names.slice(0, 4).join(', ') + (names.length > 4 ? ` and ${names.length - 4} more` : '')
  const importRisk = group.some((unit) => unit.touchesValueImport) && /\.[cm]?tsx?$/i.test(file.path)
  const jsxRisk = group.some((unit) => unit.jsx)
  const evidence = [
    'No symbol path from exports, retained declarations or executable top-level statements.',
    'These module-private declarations have no detected initialization effects.',
  ]
  if (group.length > 1)
    evidence.push(`Remove all ${group.length} statements together to avoid dangling references.`)
  if (importRisk)
    evidence.push('Removing the last use of a value import can change TypeScript import elision.')
  if (jsxRisk) evidence.push('Removing JSX can change the factory or runtime imports emitted by a build.')
  return {
    ...related[0],
    related: related.slice(1),
    kind: 'code',
    rule: 'ts.unreachable-group',
    title: `Unreachable private ${names.length === 1 ? 'declaration' : 'group'}: ${titleNames}`,
    evidence,
    risk: importRisk || jsxRisk ? 'review' : 'safe',
    ...(importRisk || jsxRisk
      ? {
          bytes: group.reduce(
            (size, unit) => size + Buffer.byteLength(unit.statement.getText(file.source)),
            0,
          ),
        }
      : { edits: group.map((unit) => removeStatement(file, unit.index)) }),
  }
}

/** Resolve all potentially relevant names in one compiler call. Only module
 * locals enter the graph, so matching a name in another file never establishes
 * liveness. Non-candidates, including effects and public exports, are roots. */
export async function analyzeFile(
  file: ModuleFile,
  checker: Checker,
  factories: Set<string>,
): Promise<Proposal[]> {
  const { source } = file
  if (!ts.isExternalModule(source) && !source.statements.some(moduleBoundary)) return []

  const graph = new Map<Unit, Set<Unit>>()
  const roots = new Set<Unit>()
  const byName = new Map<string, { unit: Unit; id: ts.Identifier }>()
  const owners = new Map<ts.Statement, Unit>()
  const imports = new Map<ts.ImportDeclaration, Unit[]>()
  let otherBoundary = false
  for (const [index, statement] of source.statements.entries()) {
    if (
      moduleBoundary(statement) &&
      !(
        ts.isImportDeclaration(statement) &&
        statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
      )
    )
      otherBoundary = true
    const names = ts.isImportDeclaration(statement) ? importedNames(statement) : privateNames(statement)
    if (!names.length) continue
    const units = (ts.isImportDeclaration(statement) ? names.map((name) => [name]) : [names]).map(
      (names) => ({ index, names, statement, touchesValueImport: false }),
    )
    if (ts.isImportDeclaration(statement)) imports.set(statement, units)
    else owners.set(statement, units[0])
    const keep = guarded(source, statement)
    for (const unit of units) {
      graph.set(unit, new Set())
      if (keep) roots.add(unit)
      for (const id of unit.names) {
        const previous = byName.get(id.text)
        if (previous) {
          roots.add(previous.unit)
          roots.add(unit)
        }
        byName.set(id.text, { unit, id })
      }
    }
  }
  if (!graph.size) return []

  const occurrences: { id: ts.Identifier; owner?: Unit }[] = []
  const ambiguous = new Set<string>()
  let dynamic = false
  let jsx = false
  for (const statement of source.statements) {
    const owner = owners.get(statement)
    walk(statement, (node) => {
      if (ts.isIdentifier(node)) {
        if (node.text === 'eval') dynamic = true
        const binding = byName.get(node.text)
        if (binding && !nonLocalName(node)) {
          occurrences.push({ id: node, owner })
          if (node !== binding.id && !directRead(node, binding.unit.statement)) ambiguous.add(node.text)
        }
      }
      if (ts.isWithStatement(node)) dynamic = true
      if (isJsx(node)) {
        jsx = true
        if (owner) owner.jsx = true
      }
    })
  }
  if (dynamic) return []
  if (jsx) {
    for (const name of jsxNames(source.text, factories)) {
      const entry = byName.get(name)
      if (entry) roots.add(entry.unit)
    }
  }

  // JSDoc types and per-file JSX pragmas aren't ordinary children of the AST.
  for (let i = source.text.indexOf('/**'); i >= 0;) {
    const end = source.text.indexOf('*/', i + 2)
    if (end < 0) break
    for (const token of source.text.slice(i, end).matchAll(/[\p{ID_Start}$_][\p{ID_Continue}$]*/gu)) {
      const entry = byName.get(token[0])
      if (entry) roots.add(entry.unit)
    }
    i = source.text.indexOf('/**', end + 2)
  }

  for (const { id, owner } of occurrences) {
    if (ambiguous.has(id.text)) continue
    const binding = byName.get(id.text)!
    if (binding.id === id) continue
    if (!owner || ts.isImportDeclaration(binding.unit.statement)) roots.add(binding.unit)
    else graph.get(owner)!.add(binding.unit)
  }
  // Set iteration includes newly retained helpers and their own dependencies.
  for (const unit of roots) for (const target of graph.get(unit)!) roots.add(target)
  if (roots.size === graph.size) return []
  for (const edges of graph.values()) edges.clear()

  // Even live imports matter to the import-elision check for dead helpers.
  const valueDependencies = new Set<string>()
  for (const { id, owner } of occurrences) {
    if (!owner || roots.has(owner)) continue
    const binding = byName.get(id.text)!
    if (ts.isImportDeclaration(binding.unit.statement) && !typeImport(binding.id))
      valueDependencies.add(id.text)
  }
  const pending = occurrences.filter(({ id, owner }) => {
    const binding = byName.get(id.text)!
    if (!roots.has(binding.unit)) return true
    return valueDependencies.has(id.text) && (binding.id === id || (owner && !roots.has(owner)))
  })
  const symbols = await checker.getSymbolAtLocation(pending.map((item) => item.id))
  const resolved = new Map(pending.map((item, index) => [item.id, symbols[index]]))
  // Shorthand names carry the object's property symbol. Trace the value
  // symbol instead, including parameters that shadow a top-level name.
  await Promise.all(
    pending
      .filter(({ id }) => ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id)
      .map(async ({ id }) => resolved.set(id, await checker.getShorthandAssignmentValueSymbol(id.parent))),
  )
  for (const { unit, id } of byName.values()) {
    if (resolved.get(id)?.declarations.length !== 1) roots.add(unit)
  }
  for (const { id, owner } of pending) {
    const binding = byName.get(id.text)!
    if (binding.id === id) continue
    const symbol = resolved.get(id)
    // Export specifiers can refer to an alias symbol instead of its target.
    if (symbol && symbol.id !== resolved.get(binding.id)?.id && !ts.isExportSpecifier(id.parent)) continue
    if (ts.isImportDeclaration(binding.unit.statement)) {
      // Only suggest bindings with no users, including dead declarations.
      roots.add(binding.unit)
      if (owner && !typeImport(binding.id)) owner.touchesValueImport = true
    } else if (owner) graph.get(owner)!.add(binding.unit)
    else roots.add(binding.unit)
  }

  const proposals: Proposal[] = []
  for (const group of unreachableGroups(graph, roots)) {
    const first = group[0]
    if (ts.isImportDeclaration(first.statement)) {
      const units = imports.get(first.statement)
      if (!units) continue
      imports.delete(first.statement)
      const unused = units.filter((unit) => !roots.has(unit)).map((unit) => unit.names[0])
      proposals.push(importFinding(file, first.index, first.statement, unused, units.length, !otherBoundary))
      if (unused.length === units.length) otherBoundary = true
    } else proposals.push(privateFinding(file, group))
  }
  return proposals
}
