import * as ts from 'typescript/ast'
import type { Edit } from '../model.js'

export interface ModuleFile {
  source: ts.SourceFile
  path: string
  bom: number
}

export function lineOf(file: ModuleFile, node: ts.Node): number {
  return file.source.getLineAndCharacterOfPosition(node.getStart(file.source)).line + 1
}

// Build transforms can inject uses invisible in the original source.
export const retention =
  /@keep|shrink-ignore|\b(?:must (?:remain|stay|be kept)|(?:do not|don['’]t) (?:remove|delete)|keep this (?:import|declaration|function|type|method))\b/i

export function guarded(source: ts.SourceFile, statement: ts.Node): boolean {
  const trivia = source.text.slice(statement.pos, statement.getStart(source))
  const leading =
    statement.pos === 0 || source.text[statement.pos - 1] === '{'
      ? trivia
      : trivia.replace(/^[ \t]*\/\/[^\r\n]*/, '')
  const trailing = /^[ \t]*(?:\/\/[^\r\n]*|\/\*[^\r\n]*?\*\/)/.exec(source.text.slice(statement.end))
  // Deleting the statement can redirect a pragma, JSDoc type or linter
  // suppression to its neighbor. Never discard an embedded license either.
  return (
    retention.test(leading) ||
    (trailing !== null && retention.test(trailing[0])) ||
    /\/\*\*|@ts-|eslint-|biome-ignore|prettier-ignore|istanbul ignore|c8 ignore|@preserve|@license|@keep|shrink-ignore/i.test(
      trivia,
    ) ||
    /\/\*!|@preserve|@license|SPDX-License-Identifier:/i.test(statement.getText(source))
  )
}

/** Remove indentation and one newline only on a dedicated line. A removed
 * statement can join two expressions via ASI or expose a directive prologue.
 * Retain a separator before a potential continuation or string directive. */
export function removeStatement(file: ModuleFile, index: number, replacement = ''): Edit {
  const { source, path, bom } = file
  const statement = source.statements[index]
  const next = source.statements[index + 1]
  let start = statement.getStart(source)
  let end = statement.end
  const text = source.text
  if (next && ts.isExpressionStatement(next) && /[([+\-/`<"']/.test(text[next.getStart(source)])) {
    replacement ||= ';'
  }
  if (!replacement) {
    const lineStart = source.getLineStarts()[source.getLineAndCharacterOfPosition(start).line]
    if (/^[ \t]*$/.test(text.slice(lineStart, start))) {
      const trailing = /^[ \t]*(?:\r\n|\n|\r|$)/.exec(text.slice(end))
      if (trailing) {
        start = lineStart
        end += trailing[0].length
      }
    }
  }
  return { path, start: start + bom, end: end + bom, replacement }
}
