import * as ts from 'typescript/ast'
import {
  hasModifier,
  inert,
  inertClass,
  importedNames,
  moduleBoundary,
  walk,
} from '../semantic/declarations.js'
import { lineOf, type ModuleFile } from '../semantic/edits.js'
import type { Module } from './model.js'
import type { Resolver } from './resolve.js'
import { protectHandler, protectPattern } from './roots.js'

const K = ts.SyntaxKind

/** Empty means importer-relative. A computed key, spread or dynamic value
 * could redirect the whole glob, so never guess a directory for it. */
function globBase(options: ts.Expression | undefined): string | undefined {
  if (!options) return ''
  if (!ts.isObjectLiteralExpression(options)) return
  let base: string | undefined
  for (const prop of options.properties) {
    if (ts.isSpreadAssignment(prop) || !prop.name) return
    if (!ts.isIdentifier(prop.name) && !ts.isStringLiteralLikeNode(prop.name)) return
    if (prop.name.text === '__proto__') return
    if (prop.name.text !== 'base') continue
    if (base !== undefined || !ts.isPropertyAssignment(prop) || !ts.isStringLiteralLikeNode(prop.initializer))
      return
    base = prop.initializer.text
    if (base && (!/^(?:\.\.?\/|\/)/.test(base) || /[*?{[(\\]/.test(base))) return
  }
  return base ?? ''
}

/** Independent of visibility. A module is deletable only when every top-level
 * statement has known initialization behavior. */
export function pureDeclaration(node: ts.Statement): boolean {
  if (hasModifier(node, K.DeclareKeyword)) return false
  if (ts.isFunctionDeclaration(node)) return !!node.body
  if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return true
  if (ts.isClassDeclaration(node)) return inertClass(node)
  if (ts.isExportAssignment(node)) return !node.isExportEquals && inert(node.expression)
  if (!ts.isVariableStatement(node) || node.declarationList.flags & ts.NodeFlags.Using) return false
  return node.declarationList.declarations.every(
    (decl) => ts.isIdentifier(decl.name) && (!decl.initializer || inert(decl.initializer)),
  )
}

function topLevel(node: ts.Statement) {
  if (ts.isImportDeclaration(node)) return importedNames(node).length > 0
  return ts.isExportDeclaration(node) || ts.isEmptyStatement(node) || pureDeclaration(node)
}

export function collect(file: Module, parsed: ModuleFile, graph: Resolver) {
  const { source } = parsed
  file.parsed = parsed
  const deployment = /(?:^|\/)serverless(?:[._-][^/]*)?\.[cm]?[jt]s$/i.test(file.path)
  if (deployment) file.keep('Deployment configuration')
  const workers = new Set(['Worker', 'SharedWorker', 'Worklet'])
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLikeNode(statement.moduleSpecifier)) continue
    const bindings = statement.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings))
      for (const spec of bindings.elements)
        if (
          (spec.propertyName ?? spec.name).text === 'Worker' &&
          /^(?:node:)?worker_threads$/.test(statement.moduleSpecifier.text)
        )
          workers.add(spec.name.text)
  }
  if (!source.statements.some(moduleBoundary)) file.keep('Global or CommonJS script')
  file.effects = !source.statements.every(topLevel)

  function link(request: string, kind: string, line: number, observe = false, required = true) {
    if (/^(?:\0|virtual:)/.test(request)) file.scope.block('virtual module loader', file.path)
    const { targets, opaque, missing } = graph.resolve(file.path, request)
    if (required && missing) file.scope.block('unresolved local import', file.path)
    for (const target of targets) {
      file.connect(target, kind, line)
      if (observe || opaque) target.open = true
    }
    if (targets.size === 1 && !opaque) return targets.values().next().value
  }
  function load(arg: ts.Node | undefined, node: ts.Node, kind: string) {
    if (arg && ts.isStringLiteralLikeNode(arg)) link(arg.text, kind, lineOf(parsed, node), true)
    else if (arg && ts.isTemplateExpression(arg)) protectPattern(graph, file.path, arg.head.text)
    else if (
      arg &&
      ts.isBinaryExpression(arg) &&
      arg.operatorToken.kind === K.PlusToken &&
      ts.isStringLiteralLikeNode(arg.left)
    )
      protectPattern(graph, file.path, arg.left.text)
    else file.scope.block('computed module loader', file.path)
  }
  function glob(arg: ts.Node | undefined, base: string) {
    if (arg && ts.isArrayLiteralExpression(arg)) {
      for (const element of arg.elements) glob(element, base)
    } else if (arg && ts.isStringLiteralLikeNode(arg)) {
      if (!arg.text.startsWith('!')) protectPattern(graph, file.path, arg.text.split(/[*?{[(]/, 1)[0], base)
    } else file.scope.block('computed module loader', file.path)
  }

  for (const ref of source.referencedFiles)
    link(ref.fileName.startsWith('/') ? ref.fileName : './' + ref.fileName, 'reference', 1, true)
  for (const doc of source.text.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
    for (const match of doc[0].matchAll(/(?:\bimport\s*\(|@import\b[^@\n]*?\bfrom)\s*['"]([^'"\n]+)['"]/g)) {
      const line = source.getLineAndCharacterOfPosition(doc.index + match.index).line + 1
      link(match[1], 'JSDoc', line, true)
    }
  }

  walk(source, (node) => {
    if (
      deployment &&
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteralLikeNode(node.name)) &&
      /^handler$/i.test(node.name.text)
    ) {
      protectHandler(
        graph,
        file.path,
        ts.isPropertyAssignment(node) && ts.isStringLiteralLikeNode(node.initializer)
          ? node.initializer.text
          : undefined,
      )
    }
    if (
      ts.isExpressionStatement(node) &&
      ts.isStringLiteral(node.expression) &&
      /^(?:use server|use client|use cache)$/.test(node.expression.text)
    )
      file.keep('Framework directive')
    else if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (!node.moduleSpecifier || !ts.isStringLiteralLikeNode(node.moduleSpecifier)) return
      const top = ts.isSourceFile(node.parent)
      const kind = ts.isImportDeclaration(node) ? (node.importClause ? 'import' : 'side effect') : 're-export'
      const target = link(node.moduleSpecifier.text, kind, lineOf(parsed, node), !top)
      if (!target || !top) return
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause
        if (clause?.name) target.used.add('default')
        const named = clause?.namedBindings
        if (named && ts.isNamedImports(named)) {
          for (const item of named.elements) target.used.add((item.propertyName ?? item.name).text)
        } else if (named) target.open = true
      } else if (!node.exportClause) file.stars.add(target)
      else if (ts.isNamespaceExport(node.exportClause)) target.open = true
      else file.relays.set(node.pos, target)
    } else if (ts.isExternalModuleReference(node)) load(node.expression, node, 'require')
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      load(node.argument.literal, node, 'type')
    else if (ts.isModuleDeclaration(node)) {
      file.keep('Module augmentation or namespace')
      if (ts.isStringLiteralLikeNode(node.name))
        link(node.name.text, 'augmentation', lineOf(parsed, node), true, false)
    } else if (ts.isExportAssignment(node) && node.isExportEquals) file.keep('CommonJS export')
    else if (ts.isIdentifier(node)) {
      const parent = node.parent
      if (
        node.text === 'eval' ||
        (node.text === 'Function' &&
          (ts.isNewExpression(parent) || ts.isCallExpression(parent)) &&
          parent.expression === node)
      )
        file.scope.block('dynamic evaluation', file.path)
      if (node.text === 'exports') file.open = true
      if (node.text === 'createRequire') file.scope.block('custom require', file.path)
      if (node.text === 'require') {
        if (
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === node &&
          parent.name.text === 'main' &&
          ts.isBinaryExpression(parent.parent)
        ) {
          file.keep('CommonJS entry check')
          return
        }
        const direct =
          (ts.isCallExpression(parent) && parent.expression === node) ||
          (ts.isPropertyAccessExpression(parent) &&
            ts.isCallExpression(parent.parent) &&
            parent.parent.expression === parent &&
            ((parent.expression === node && /^(?:resolve|context)$/.test(parent.name.text)) ||
              (parent.name === node &&
                ts.isIdentifier(parent.expression) &&
                parent.expression.text === 'module')))
        if (!direct) file.scope.block('indirect require', file.path)
      }
    } else if (
      ts.isPropertyAccessExpression(node) &&
      ts.isMetaProperty(node.expression) &&
      /^(?:glob|globEager|resolve)$/.test(node.name.text) &&
      !(ts.isCallExpression(node.parent) && node.parent.expression === node)
    ) {
      file.scope.block('computed module loader', file.path)
    } else if (
      ts.isElementAccessExpression(node) &&
      (ts.isMetaProperty(node.expression) ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'module'))
    ) {
      file.scope.block('computed module loader', file.path)
    } else if (
      ts.isNewExpression(node) &&
      (ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression))
    ) {
      const arg = node.arguments?.[0]
      const constructor = ts.isIdentifier(node.expression) ? node.expression.text : node.expression.name.text
      if (constructor === 'URL') {
        if (arg && ts.isStringLiteralLikeNode(arg)) link(arg.text, 'URL', lineOf(parsed, node), true, false)
        else if (node.arguments?.[1]?.getText(source) === 'import.meta.url') load(arg, node, 'URL')
      } else if (workers.has(constructor) && !(arg && ts.isNewExpression(arg))) load(arg, node, 'worker')
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression
      const arg = node.arguments[0]
      if (callee.kind === K.ImportKeyword) load(arg, node, 'dynamic import')
      else if (ts.isIdentifier(callee)) {
        if (callee.text === 'require') load(arg, node, 'require')
        else if (callee.text === 'importScripts')
          for (const item of node.arguments) load(item, node, 'worker')
      } else if (ts.isPropertyAccessExpression(callee)) {
        const receiver = callee.expression
        const name = callee.name.text
        if (ts.isMetaProperty(receiver) && /^(?:glob|globEager)$/.test(name)) {
          const base = globBase(node.arguments[1])
          if (base === undefined) file.scope.block('unresolved glob base', file.path)
          else glob(arg, base)
        } else if (ts.isIdentifier(receiver) && receiver.text === 'require' && name === 'context') {
          if (arg && ts.isStringLiteralLikeNode(arg)) protectPattern(graph, file.path, arg.text + '/')
          else file.scope.block('computed module loader', file.path)
        } else if (
          (ts.isMetaProperty(receiver) ||
            (ts.isIdentifier(receiver) && /^(?:require|module)$/.test(receiver.text))) &&
          /^(?:require|resolve|register)$/.test(name)
        )
          load(arg, node, 'resolve')
        else if (
          ts.isIdentifier(receiver) &&
          /^(?:vi|jest)$/.test(receiver.text) &&
          /^(?:mock|doMock|unmock|requireActual|importActual)$/.test(name) &&
          arg &&
          ts.isStringLiteralLikeNode(arg)
        )
          link(arg.text, 'mock', lineOf(parsed, node), true, false)
      }
    } else if (ts.isTemplateExpression(node)) {
      const suffix = node.templateSpans.at(-1)?.literal.text
      if (suffix && /^\/[\p{L}\p{N}_@./#-]+$/u.test(suffix))
        link(suffix, 'template URL', lineOf(parsed, node), true, false)
    } else if (
      ts.isStringLiteralLikeNode(node) &&
      (/^(?:\.\.?\/|\/|#)[\p{L}\p{N}_@.#-]/u.test(node.text) || /[.][cm]?[jt]sx?$/i.test(node.text)) &&
      !ts.isImportDeclaration(node.parent) &&
      !ts.isExportDeclaration(node.parent) &&
      !ts.isExternalModuleReference(node.parent) &&
      !ts.isLiteralTypeNode(node.parent) &&
      !ts.isNewExpression(node.parent) &&
      !(
        ts.isCallExpression(node.parent) &&
        (node.parent.expression.kind === K.ImportKeyword ||
          (ts.isIdentifier(node.parent.expression) && node.parent.expression.text === 'require'))
      )
    )
      link(node.text, 'literal', lineOf(parsed, node), true, false)
  })
}
