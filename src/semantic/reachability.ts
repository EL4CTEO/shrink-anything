import * as ts from 'typescript/ast'
import type { Checker } from 'typescript/async'
import type { Proposal } from '../model.js'
import { importedNames, moduleBoundary, privateNames, typeImport, walk } from './declarations.js'
import { guarded, lineOf, removeStatement, type ModuleFile } from './edits.js'
import { unreachableGroups } from './graph.js'
import { importFinding } from './imports.js'

interface Unit {
  index: number
  names: ts.Identifier[]
  statement: ts.Statement
  touchesValueImport: boolean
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
  const evidence = [
    'No symbol path from exports, retained declarations or executable top-level statements.',
    'These module-private declarations have no detected initialization effects.',
  ]
  if (group.length > 1)
    evidence.push(`Remove all ${group.length} statements together to avoid dangling references.`)
  if (importRisk)
    evidence.push('Removing the last use of a value import can change TypeScript import elision.')
  return {
    ...related[0],
    related: related.slice(1),
    kind: 'code',
    rule: 'ts.unreachable-group',
    title: `Unreachable private ${names.length === 1 ? 'declaration' : 'group'}: ${titleNames}`,
    evidence,
    risk: importRisk ? 'review' : 'safe',
    ...(importRisk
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
  let dynamic = false
  let jsx = false
  for (const statement of source.statements) {
    const owner = owners.get(statement)
    walk(statement, (node) => {
      if (ts.isIdentifier(node)) {
        if (node.text === 'eval') dynamic = true
        if (byName.has(node.text)) occurrences.push({ id: node, owner })
      }
      if (ts.isWithStatement(node)) dynamic = true
      if (ts.isJsxSelfClosingElement(node) || ts.isJsxElement(node) || ts.isJsxFragment(node)) jsx = true
    })
  }
  if (dynamic) return []
  if (jsx) {
    for (const name of factories) {
      const entry = byName.get(name)
      if (entry) roots.add(entry.unit)
    }
    for (const pragma of source.text.matchAll(/@jsx(?:Frag)?\s+([\p{ID_Start}$_][\p{ID_Continue}$]*)/gu)) {
      const entry = byName.get(pragma[1])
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

  const symbols = await checker.getSymbolAtLocation(occurrences.map((item) => item.id))
  const resolved = new Map(occurrences.map((item, index) => [item.id, symbols[index]]))
  // Shorthand names carry the object's property symbol. Trace the value
  // symbol instead, including parameters that shadow a top-level name.
  await Promise.all(
    occurrences
      .filter(({ id }) => ts.isShorthandPropertyAssignment(id.parent))
      .map(async ({ id }) => resolved.set(id, await checker.getShorthandAssignmentValueSymbol(id.parent))),
  )
  for (const { unit, id } of byName.values()) {
    if (resolved.get(id)?.declarations.length !== 1) roots.add(unit)
  }
  for (const { id, owner } of occurrences) {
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
