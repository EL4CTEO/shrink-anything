import path from 'node:path/posix'
import * as ts from 'typescript/ast'
import type { Project, Proposal } from '../model.js'
import { moduleBoundary, walk } from './declarations.js'
import type { ModuleFile } from './edits.js'
import { resolutionHints } from './resolution.js'

const conventionalEntry =
  /(?:^|\/)(?:__tests__|tests?|specs?|scripts?|bin|pages|routes|app|api|examples?|migrations|fixtures|stories|e2e|workers?|plugins?|\.storybook)\/|(?:^|\/)(?:index|main|entry|server|app|cli|mod|lib|middleware|worker|setup|bootstrap)\.|\.(?:config|test|spec|stories|setup|worker)\./i
const stem = (name: string) => name.replace(/\.(?:[cm]?[jt]s|[jt]sx)$/i, '').toLowerCase()

/** File-level reports are evidence only. Public entrypoints may live outside
 * the scan. Use literal links, including protected files, package metadata,
 * aliases and JS paths that resolve to TS. Suppress this pass if the dependency
 * graph is incomplete or we detect a computed import. */
export function moduleFindings(project: Project, files: ModuleFile[]): Proposal[] {
  if (files.length < 2) return []
  const byStem = new Map<string, ModuleFile[]>()
  const byName = new Map<string, ModuleFile[]>()
  const roots = new Set<ModuleFile>()
  const edges = new Map<ModuleFile, Set<ModuleFile>>()
  for (const file of files) {
    const key = stem(file.path)
    const name = path.basename(key)
    if (!byStem.has(key)) byStem.set(key, [])
    if (!byName.has(name)) byName.set(name, [])
    byStem.get(key)!.push(file)
    byName.get(name)!.push(file)
    edges.set(file, new Set())
  }
  const sources = new Map(project.files.map((file) => [file.path, file]))
  const hints = resolutionHints(project)
  if (hints.publicRoots.has('')) return []
  const packageRoots = [...hints.publicRoots]
  for (const file of project.files) {
    if (!file.text || /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file.path)) continue
    // Protect package entry points even when emitted under a different directory.
    for (const token of file.text.matchAll(/[\p{L}\p{N}_.@-]+/gu)) {
      for (const item of byName.get(stem(token[0])) ?? []) roots.add(item)
      if (/\.d\.[cm]?ts$/i.test(token[0])) {
        for (const item of byName.get(stem(token[0]).slice(0, -2)) ?? []) roots.add(item)
      }
    }
  }
  let computed = false
  for (const file of files) {
    const { source } = file
    if (
      sources.get(file.path)?.protected ||
      packageRoots.some((base) => file.path.startsWith(base)) ||
      source.isDeclarationFile ||
      conventionalEntry.test(file.path) ||
      source.text.startsWith('#!') ||
      (!ts.isExternalModule(source) && !source.statements.some(moduleBoundary))
    )
      roots.add(file)
    const out = edges.get(file)!
    const link = (request: string) => {
      for (const mapped of hints.resolve(request)) {
        const key = stem(mapped)
        for (const item of byStem.get(key) ?? byStem.get(key + '/index') ?? []) out.add(item)
      }
      const key = stem(request.replace(/^#/, '').split(/[?#]/, 1)[0].replaceAll('\\', '/'))
      const target = key.startsWith('.') ? path.join(path.dirname(file.path).toLowerCase(), key) : key
      const matches = byStem.get(target) ?? byStem.get(target + '/index') ?? byName.get(path.basename(key))
      if (matches) for (const item of matches) out.add(item)
    }
    for (const reference of source.referencedFiles) link(reference.fileName)
    walk(source, (node) => {
      if (ts.isStringLiteralLikeNode(node)) link(node.text)
      if (ts.isCallExpression(node)) {
        const expression = node.expression
        const requireResolve =
          ts.isPropertyAccessExpression(expression) &&
          ts.isIdentifier(expression.expression) &&
          expression.expression.text === 'require' &&
          expression.name.text === 'resolve'
        if (
          expression.kind === ts.SyntaxKind.ImportKeyword ||
          requireResolve ||
          (ts.isIdentifier(expression) && expression.text === 'require')
        ) {
          if (!node.arguments.length || !ts.isStringLiteralLikeNode(node.arguments[0])) computed = true
        }
        if (
          ts.isPropertyAccessExpression(expression) &&
          /^(?:glob|globEager|context)$/.test(expression.name.text)
        )
          computed = true
      }
    })
    if (computed) return []
  }
  if (!roots.size) return []
  const pending = [...roots]
  const reachable = new Set(roots)
  while (pending.length) {
    for (const target of edges.get(pending.pop()!)!) {
      if (reachable.has(target)) continue
      reachable.add(target)
      pending.push(target)
    }
  }
  return files
    .filter((file) => !reachable.has(file))
    .map((file) => ({
      path: file.path,
      line: 1,
      kind: 'file',
      risk: 'review',
      rule: 'ts.unreferenced-module',
      title: `Potentially unused module: ${file.path}`,
      bytes: sources.get(file.path)!.bytes,
      evidence: [
        `No literal reference path from ${roots.size} inferred entry file(s) in this scan.`,
        'External consumers, framework conventions and custom resolution can hide links. Review exports and effects before deletion.',
      ],
    }))
}
