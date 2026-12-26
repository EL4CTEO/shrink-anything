import * as ts from 'typescript/ast'
import { hasModifier, walk } from '../semantic/declarations.js'
import { lineOf, type ModuleFile } from '../semantic/edits.js'
import type { SurfaceModule } from './graph.js'
import type { Gap, Resolve } from './resolve.js'

const K = ts.SyntaxKind
type Binding = ReturnType<SurfaceModule['binding']>

function namesOf(binding: ts.BindingName) {
  const pending = [binding]
  const names: ts.Identifier[] = []
  while (pending.length) {
    const node = pending.pop()!
    if (ts.isIdentifier(node)) names.push(node)
    else for (const element of node.elements) if (element.name) pending.push(element.name)
  }
  return names
}

/** Narrow a namespace only when the immediate use names its keys. An
 * escape, rest pattern or computed key keeps the entire namespace live. */
function observe(target: SurfaceModule, expression: ts.Node) {
  let node = expression
  while (ts.isParenthesizedExpression(node.parent)) node = node.parent
  const parent = node.parent
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
    target.binding(parent.name.text).used = true
  } else if (ts.isQualifiedName(parent) && parent.left === node) {
    target.binding(parent.right.text).used = true
  } else if (
    ts.isElementAccessExpression(parent) &&
    parent.expression === node &&
    ts.isStringLiteralLikeNode(parent.argumentExpression)
  ) {
    target.binding(parent.argumentExpression.text).used = true
  } else if (
    ts.isVariableDeclaration(parent) &&
    parent.initializer === node &&
    ts.isObjectBindingPattern(parent.name)
  ) {
    for (const element of parent.name.elements) {
      const key = element.propertyName ?? element.name
      if (element.dotDotDotToken || !key || !(ts.isIdentifier(key) || ts.isStringLiteralLikeNode(key))) {
        target.open = true
        return
      }
      target.binding(key.text).used = true
    }
  } else target.open = true
}

export function collect(
  file: SurfaceModule,
  source: ts.SourceFile,
  resolve: Resolve,
  gap: Gap,
  unknown: SurfaceModule,
) {
  const module: ModuleFile = { path: file.path, source, bom: 0 }
  const link = (request: ts.Expression | undefined) =>
    request && ts.isStringLiteralLikeNode(request) ? resolve(file.path, request.text) : undefined
  const protect = (target: SurfaceModule | undefined) => {
    if (target) target.open = true
  }
  const imports = new Map<string, { id: ts.Identifier; binding: Binding; forwarded: boolean }>()
  const namespaces = new Map<string, { id: ts.Identifier; target: SurfaceModule; seen: boolean }>()
  const forwarding = new Set<ts.Node>()
  if (source.isDeclarationFile || source.text.startsWith('#!')) file.open = true
  for (const { fileName } of source.referencedFiles)
    protect(resolve(file.path, fileName.startsWith('/') ? fileName : './' + fileName))

  // Collect imports first. A local export list can precede its import.
  for (const statement of source.statements) {
    if (
      ts.isExpressionStatement(statement) &&
      ts.isStringLiteral(statement.expression) &&
      statement.expression.text === 'use server'
    )
      file.open = true
    if (!ts.isImportDeclaration(statement)) continue
    const target = link(statement.moduleSpecifier)
    if (!target) continue
    const clause = statement.importClause
    const named = clause?.namedBindings
    if (
      !clause ||
      (!clause.name && named && ts.isNamedImports(named) && !named.elements.length && !clause.phaseModifier)
    ) {
      target.effects++
      continue
    }
    if (clause.name)
      imports.set(clause.name.text, { id: clause.name, binding: target.binding('default'), forwarded: false })
    if (named && ts.isNamedImports(named)) {
      for (const spec of named.elements) {
        const binding = target.binding((spec.propertyName ?? spec.name).text)
        imports.set(spec.name.text, { id: spec.name, binding, forwarded: false })
      }
    } else if (named) namespaces.set(named.name.text, { id: named.name, target, seen: false })
  }

  function local(id: ts.Node): Binding | undefined {
    if (!ts.isIdentifier(id)) return
    const item = imports.get(id.text)
    if (!item) return
    item.forwarded = true
    forwarding.add(id)
    return item.binding
  }

  for (const statement of source.statements) {
    if (
      !ts.isExportDeclaration(statement) &&
      !ts.isExportAssignment(statement) &&
      !hasModifier(statement, K.ExportKeyword)
    )
      continue
    const trivia = source.text.slice(statement.pos, statement.getStart(source))
    const keep =
      hasModifier(statement, K.DeclareKeyword) ||
      /@(?:keep|public|api\s+public)\b|shrink-ignore/i.test(trivia)
    function expose(name: string, node: ts.Node, target?: Binding) {
      file.expose(name, lineOf(module, node), target)
      if (keep) file.binding(name).used = true
    }
    if (ts.isExportDeclaration(statement)) {
      const target = link(statement.moduleSpecifier)
      const clause = statement.exportClause
      if (!clause) {
        if (target) file.stars.add(target)
        if (keep) protect(target)
      } else if (ts.isNamespaceExport(clause)) {
        protect(target)
        expose(clause.name.text, clause.name)
      } else {
        for (const spec of clause.elements) {
          const original = spec.propertyName ?? spec.name
          const parent = statement.moduleSpecifier ? target?.binding(original.text) : local(original)
          expose(spec.name.text, spec.name, parent)
        }
      }
    } else if (ts.isExportAssignment(statement)) {
      if (statement.isExportEquals) file.open = true
      else expose('default', statement, local(statement.expression))
    } else {
      if (hasModifier(statement, K.DefaultKeyword)) expose('default', statement)
      else if (ts.isVariableStatement(statement)) {
        for (const decl of statement.declarationList.declarations)
          for (const id of namesOf(decl.name)) expose(id.text, id)
      } else if (
        ts.isClassDeclaration(statement) ||
        ts.isFunctionDeclaration(statement) ||
        ts.isEnumDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isModuleDeclaration(statement)
      ) {
        if (statement.name && ts.isIdentifier(statement.name)) expose(statement.name.text, statement.name)
      }
    }
  }

  let computed = false
  let jsx = false
  walk(source, (node) => {
    if (ts.isIdentifier(node)) {
      const exported = file.bindings.get(node.text)
      if (exported?.line) exported.mentions++
      const item = imports.get(node.text)
      if (item && item.id !== node && !forwarding.has(node)) item.binding.used = true
      const ns = namespaces.get(node.text)
      if (ns && ns.id !== node) {
        ns.seen = true
        observe(ns.target, node)
      }
    } else if (ts.isJsxSelfClosingElement(node) || ts.isJsxElement(node) || ts.isJsxFragment(node)) jsx = true
    else if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && !ts.isSourceFile(node.parent))
      protect(link(node.moduleSpecifier))
    else if (ts.isExternalModuleReference(node)) protect(link(node.expression))
    else if (ts.isModuleDeclaration(node) && ts.isStringLiteralLikeNode(node.name)) protect(link(node.name))
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const name = node.argument.literal
      if (!ts.isStringLiteralLikeNode(name)) return
      const target = resolve(file.path, name.text)
      let qualifier = node.qualifier
      while (qualifier && ts.isQualifiedName(qualifier)) qualifier = qualifier.left
      if (target && qualifier) target.binding(qualifier.text).used = true
      else protect(target)
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      /^(?:Worker|SharedWorker|URL)$/.test(node.expression.text)
    ) {
      const request = node.arguments?.[0]
      if (
        request &&
        ts.isStringLiteralLikeNode(request) &&
        request.text.startsWith('.') &&
        /\.[cm]?[jt]sx?$/.test(request.text)
      )
        protect(link(request))
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression
      const request = node.arguments[0]
      if (ts.isPropertyAccessExpression(callee)) {
        const receiver = callee.expression
        if (
          ts.isMetaProperty(receiver) ||
          (ts.isIdentifier(receiver) && /^(?:require|module)$/.test(receiver.text))
        ) {
          if (/^(?:glob|globEager|context)$/.test(callee.name.text)) computed = true
          if (/^(?:resolve|require)$/.test(callee.name.text)) {
            // Resolving a path alone does not read any exports.
            if (request && ts.isStringLiteralLikeNode(request)) protect(link(request))
            else if (callee.name.text === 'require') computed = true
          }
        }
      }
      const dynamic = callee.kind === K.ImportKeyword
      if (!dynamic && !(ts.isIdentifier(callee) && callee.text === 'require')) return
      const target = request && ts.isStringLiteralLikeNode(request) ? link(request) : unknown
      if (!target) return
      if (!dynamic) observe(target, node)
      else {
        // Promise assimilation can invoke an exported then without a read.
        target.binding('then').used = true
        if (ts.isAwaitExpression(node.parent)) observe(target, node.parent)
        else target.open = true
      }
    }
  })

  // JSDoc references are outside the regular AST child traversal.
  const comments = new Set<string>()
  for (let start = source.text.indexOf('/**'); start >= 0;) {
    const end = source.text.indexOf('*/', start + 2)
    if (end < 0) break
    const doc = source.text.slice(start, end)
    for (const [name] of doc.matchAll(/[\p{ID_Start}$_][\p{ID_Continue}$]*/gu))
      if (imports.has(name) || namespaces.has(name)) comments.add(name)
    for (const match of doc.matchAll(/(?:\bimport\s*\(|@import\b[^@\n]*?\bfrom)\s*['"]([^'"]+)['"]/g))
      protect(resolve(file.path, match[1]))
    start = source.text.indexOf('/**', end + 2)
  }
  for (const { id, binding, forwarded } of imports.values()) {
    if (!forwarded || jsx || comments.has(id.text)) binding.used = true
  }
  for (const { id, target, seen } of namespaces.values()) {
    if (!seen || comments.has(id.text) || (jsx && id.text === 'React')) target.open = true
  }
  if (computed || unknown.open) gap(file.path, `Surface found a computed module load in ${file.path}.`)
}
