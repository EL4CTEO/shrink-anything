import path from 'node:path/posix'
import * as ts from 'typescript/ast'
import type { Checker } from 'typescript/async'
import type { Proposal } from '../model.js'
import { hasModifier, moduleBoundary, walk } from './declarations.js'
import { guarded, lineOf, type ModuleFile } from './edits.js'
import { unreachableGroups } from './graph.js'

const K = ts.SyntaxKind
// JavaScript invokes these hooks through coercion, JSON serialization,
// async resolution and iteration, without a direct property access.
const implicitHooks = new Set([
  'then',
  'toJSON',
  'toString',
  'toLocaleString',
  'valueOf',
  'next',
  'return',
  'throw',
  'inspect',
])
type Class = ts.ClassDeclaration | ts.ClassExpression
type Key = ts.Identifier | ts.PrivateIdentifier
interface Method {
  file: ModuleFile
  parent: Class
  className: string
  node: ts.MethodDeclaration
  key: Key
}

function candidates(file: ModuleFile, parent: Class, className: string, complete: boolean): Method[] {
  if (
    parent.heritageClauses?.length ||
    hasModifier(parent, K.AbstractKeyword) ||
    hasModifier(parent, K.DeclareKeyword) ||
    parent.modifiers?.some(ts.isDecorator)
  )
    return []
  const result: Method[] = []
  for (const member of parent.members) {
    // Decorators and computed keys have evaluation hooks. Exclude classes
    // with static initialization, even if a particular method looks unused.
    if (
      ts.isClassStaticBlockDeclaration(member) ||
      (ts.isPropertyDeclaration(member) && hasModifier(member, K.StaticKeyword)) ||
      member.forEachChild((child) => {
        if (ts.isDecorator(child) || ts.isComputedPropertyName(child)) return true
        if (ts.isParameterDeclaration(child) && child.modifiers?.some(ts.isDecorator)) return true
        return undefined
      })
    )
      return []
    if (
      !ts.isMethodDeclaration(member) ||
      !member.body ||
      member.postfixToken ||
      hasModifier(member, K.StaticKeyword) ||
      hasModifier(member, K.OverrideKeyword) ||
      guarded(file.source, member)
    )
      continue
    const key = member.name
    if (
      ts.isPrivateIdentifier(key) ||
      (complete &&
        ts.isIdentifier(key) &&
        hasModifier(member, K.PrivateKeyword) &&
        !implicitHooks.has(key.text))
    ) {
      result.push({ file, parent, className, node: member, key })
    }
  }
  return result
}

/** Limit reports to named top-level classes. When an entire class is already
 * a candidate there is no incremental saving from a second finding. */
function collect(files: ModuleFile[], findings: Proposal[], complete: boolean) {
  const dead = new Set<string>()
  for (const finding of findings) {
    if (finding.rule !== 'ts.unreachable-group') continue
    for (const location of [finding, ...(finding.related ?? [])])
      dead.add(location.path + '\0' + location.name)
  }
  const methods: Method[] = []
  for (const file of files) {
    const { source } = file
    if (source.isDeclarationFile || (!ts.isExternalModule(source) && !source.statements.some(moduleBoundary)))
      continue
    for (const statement of source.statements) {
      if (
        ts.isClassDeclaration(statement) &&
        statement.name &&
        !dead.has(file.path + '\0' + statement.name.text)
      )
        methods.push(...candidates(file, statement, statement.name.text, complete))
      if (ts.isVariableStatement(statement)) {
        for (const binding of statement.declarationList.declarations) {
          if (
            ts.isIdentifier(binding.name) &&
            binding.initializer &&
            ts.isClassExpression(binding.initializer)
          )
            methods.push(...candidates(file, binding.initializer, binding.name.text, complete))
        }
      }
    }
  }
  return methods
}

function report(group: Method[]): Proposal {
  const locations = group.map((item) => ({
    path: item.file.path,
    line: lineOf(item.file, item.key),
    name: item.className + '.' + item.key.text,
  }))
  const names = locations
    .slice(0, 3)
    .map((item) => item.name)
    .join(', ')
  const evidence = [
    'No resolved path from a constructor, field, accessor or retained method to these private methods.',
    'Review runtime dispatch, framework metadata and external consumers before changing the class.',
  ]
  if (group.length > 1)
    evidence.push(`The ${group.length} methods form a connected group. Review them together.`)
  if (group.some((method) => ts.isIdentifier(method.key)))
    evidence.push('TypeScript private methods remain accessible through ordinary JavaScript properties.')
  return {
    ...locations[0],
    related: locations.slice(1),
    kind: 'code',
    rule: 'ts.unused-private-method',
    risk: 'review',
    title: `Potentially unused private ${group.length === 1 ? 'method' : 'methods'}: ${names}${group.length > 3 ? '…' : ''}`,
    evidence,
    bytes: group.reduce((sum, item) => sum + Buffer.byteLength(item.node.getText(item.file.source)), 0),
  }
}

const basename = (value: string) => path.basename(value).replace(/\.[cm]?[jt]sx?$/i, '')

function isReflection(node: ts.Identifier): boolean {
  if (/^(?:Reflect|Proxy|__decorate|__esDecorate|__metadata)$/.test(node.text)) return true
  const receiver = node.parent
  if (!ts.isPropertyAccessExpression(receiver) || receiver.name !== node) return false
  if (node.text === 'metadata')
    return ts.isIdentifier(receiver.expression) && receiver.expression.text === 'Symbol'
  return /^(?:getOwnPropertyNames|getOwnPropertyDescriptors?|getPrototypeOf|ownKeys|defineProperties|defineProperty|prototype)$/.test(
    node.text,
  )
}

/** #names are lexically scoped. TypeScript private methods are ordinary
 * runtime properties, so even string keys and protected files are evidence.
 * Treat uncertain lookups as roots and never produce automatic edits. */
export async function methodFindings(
  files: ModuleFile[],
  checker: Checker,
  findings: Proposal[],
  complete: boolean,
  loadProtected: () => Promise<ModuleFile[] | undefined>,
): Promise<Proposal[]> {
  const methods = collect(files, findings, complete)
  if (!methods.length) return []
  const graph = new Map(methods.map((item) => [item, new Set<Method>()]))
  const roots = new Set<Method>()
  const byKey = new Map<string, Method[]>()
  const byNode = new Map(methods.map((item) => [item.node, item]))
  const local = new Map<ModuleFile, Method[]>()
  for (const item of methods) {
    if (!local.has(item.file)) local.set(item.file, [])
    local.get(item.file)!.push(item)
    if (!byKey.has(item.key.text)) byKey.set(item.key.text, [])
    byKey.get(item.key.text)!.push(item)
  }
  const exposed = new Map<string, Method[]>()
  for (const item of methods) {
    if (ts.isPrivateIdentifier(item.key)) continue
    for (const name of [item.className, basename(item.file.path)]) {
      if (!exposed.has(name)) exposed.set(name, [])
      exposed.get(name)!.push(item)
    }
  }

  async function visit(file: ModuleFile) {
    const own = local.get(file) ?? []
    const refs: Key[] = []
    const mentions = new Set<string>()
    let dynamic = false
    let reflection = false
    let evaluate = false
    walk(file.source, (node) => {
      if (ts.isStringLiteralLikeNode(node)) {
        const key = basename(node.text)
        if (exposed.has(key)) mentions.add(key)
        for (const item of byKey.get(node.text) ?? [])
          if (ts.isIdentifier(item.key) || item.file === file) roots.add(item)
      }
      if (
        ts.isElementAccessExpression(node) &&
        !ts.isStringLiteralLikeNode(node.argumentExpression) &&
        !ts.isNumericLiteral(node.argumentExpression)
      )
        dynamic = true
      if (ts.isIdentifier(node)) {
        if (exposed.has(node.text)) mentions.add(node.text)
        if (node.text === 'eval') evaluate = true
        if (isReflection(node)) reflection = true
      }
      if (!(ts.isPrivateIdentifier(node) || ts.isIdentifier(node)) || !byKey.has(node.text)) return
      const parent = node.parent
      if (ts.isMethodDeclaration(parent) && node === parent.name) return
      if (ts.isPrivateIdentifier(node) || (ts.isPropertyAccessExpression(parent) && parent.name === node))
        refs.push(node)
      else if (
        ts.isBindingElement(parent) ||
        ts.isShorthandPropertyAssignment(parent) ||
        ts.isPropertyAssignment(parent)
      )
        for (const item of byKey.get(node.text)!) roots.add(item)
    })
    if (evaluate || reflection) for (const item of own) roots.add(item)
    if (dynamic || reflection || evaluate) {
      for (const item of own) if (ts.isIdentifier(item.key)) roots.add(item)
      for (const name of mentions) for (const item of exposed.get(name)!) roots.add(item)
    }
    if (!own.length) {
      for (const ref of refs)
        if (ts.isIdentifier(ref)) for (const item of byKey.get(ref.text)!) roots.add(item)
      return
    }
    // getReferencesToSymbolInFile omits private identifiers on some compiler
    // versions. Resolve each occurrence, including '#field in object', instead.
    const symbols = await checker.getSymbolAtLocation([...own.map((item) => item.key), ...refs])
    const declared = new Map<number, Method>()
    for (const [index, item] of own.entries()) {
      const symbol = symbols[index]
      if (symbol?.declarations.length !== 1) roots.add(item)
      else declared.set(symbol.id, item)
    }
    for (const [index, ref] of refs.entries()) {
      const symbol = symbols[own.length + index]
      const target = symbol && declared.get(symbol.id)
      if (!target) {
        for (const item of byKey.get(ref.text)!) {
          if (ts.isIdentifier(ref) || item.file === file) roots.add(item)
        }
        continue
      }
      let node: ts.Node = ref.parent
      while (node !== target.parent && !ts.isSourceFile(node) && !ts.isMethodDeclaration(node))
        node = node.parent
      const owner = ts.isMethodDeclaration(node) ? byNode.get(node) : undefined
      if (owner && owner.parent === target.parent) graph.get(owner)!.add(target)
      else roots.add(target)
    }
  }
  // Only a class's own file can contribute edges between its methods.
  // Other files can only retain ordinary properties, never lexical #names.
  // Once all ordinary methods are live no outside evidence can change this.
  for (const file of local.keys()) await visit(file)
  const pending = () =>
    unreachableGroups(graph, roots).some((group) => group.some((item) => ts.isIdentifier(item.key)))
  if (exposed.size && pending()) {
    for (const file of files) if (!local.has(file)) await visit(file)
    if (pending()) {
      const protectedFiles = await loadProtected()
      if (protectedFiles) {
        for (const file of protectedFiles) await visit(file)
      } else {
        // A missing tree makes external references uncertain.
        for (const item of methods) if (ts.isIdentifier(item.key)) roots.add(item)
      }
    }
  }
  return unreachableGroups(graph, roots).map(report)
}
