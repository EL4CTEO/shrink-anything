import * as ts from 'typescript/ast'
import type { Edit, Proposal } from '../model.js'
import { typeImport } from './declarations.js'
import { lineOf, removeStatement, type ModuleFile } from './edits.js'

/** Delete runs of unused specifiers without reprinting a multiline import.
 * A run takes the following comma, except at the end where it takes the
 * preceding comma. Preserve the final trailing comma if present. */
function partialEdits(file: ModuleFile, node: ts.ImportDeclaration, unused: Set<ts.Identifier>): Edit[] {
  const clause = node.importClause!
  const bindings = clause.namedBindings!
  const edits: Edit[] = []
  function cut(start: number, end: number, replacement = ''): void {
    edits.push({ path: file.path, start: start + file.bom, end: end + file.bom, replacement })
  }
  if (clause.name && unused.has(clause.name)) cut(clause.name.getStart(), bindings.getStart())
  if (ts.isNamespaceImport(bindings)) {
    if (unused.has(bindings.name)) cut(clause.name!.end, bindings.end, ' ')
    return edits
  }
  const specs = bindings.elements
  let i = 0
  while (i < specs.length) {
    if (!unused.has(specs[i].name)) {
      i++
      continue
    }
    const start = i
    while (i < specs.length && unused.has(specs[i].name)) i++
    if (i < specs.length) cut(specs[start].getStart(), specs[i].getStart())
    else if (start > 0) cut(specs[start - 1].end, specs[i - 1].end)
    else cut(clause.name!.end, bindings.end, ' ')
  }
  return edits
}

export function importFinding(
  file: ModuleFile,
  index: number,
  statement: ts.ImportDeclaration,
  unused: ts.Identifier[],
  total: number,
  retainBoundary: boolean,
): Proposal {
  const name = unused.map((id) => id.text).join(', ')
  const entire = unused.length === total
  const erased = entire
    ? statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
    : unused.every(typeImport)
  const comments = /\/\*|\/\//.test(statement.getText(file.source))
  const safe = erased && !comments
  const edits = entire
    ? [removeStatement(file, index, retainBoundary ? 'export {};' : '')]
    : partialEdits(file, statement, new Set(unused))
  return {
    path: file.path,
    line: lineOf(file, unused[0]),
    name,
    kind: 'code',
    rule: 'ts.unused-import',
    title: `Unused import: ${name}`,
    evidence: [
      `${unused.length} of ${total} imported binding(s) have no local references.`,
      !erased
        ? 'The import may have runtime effects. Check the module before changing it.'
        : comments
          ? 'Review comments in the import before removing type bindings.'
          : 'Only explicitly erased type bindings are removed.',
    ],
    risk: safe ? 'safe' : 'review',
    ...(safe
      ? { edits }
      : {
          bytes: entire
            ? Buffer.byteLength(statement.getText(file.source))
            : unused.reduce((size, id) => size + Buffer.byteLength(id.text), 0),
        }),
  }
}
