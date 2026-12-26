import * as ts from 'typescript/ast'
import type { Project } from '../model.js'
import { compilerConfigs } from './resolution.js'

export function isJsx(node: ts.Node): boolean {
  return ts.isJsxSelfClosingElement(node) || ts.isJsxElement(node) || ts.isJsxFragment(node)
}

/** Config inheritance can cross package boundaries. Keep the receiver of
 * each configured factory without executing a project's tsconfig plugins. */
export function jsxFactories(project: Project): Set<string> {
  const names = new Set(['React', 'h', 'Fragment', 'jsx', 'jsxs'])
  for (const { options } of compilerConfigs(project).values()) {
    for (const key of ['jsxFactory', 'jsxFragmentFactory', 'reactNamespace']) {
      const value = options?.[key]
      if (typeof value !== 'string') continue
      const receiver = value.trim().split('.', 1)[0].trim()
      if (receiver) names.add(receiver)
    }
  }
  return names
}

export function* jsxNames(text: string, factories: ReadonlySet<string>): Iterable<string> {
  yield* factories
  for (const pragma of text.matchAll(/@jsx(?:Frag)?\s+([\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*)/gu))
    yield pragma[1]
}
