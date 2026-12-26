import * as ts from 'typescript/ast'
import { compare, digest } from '../edits.js'
import type { Edit, Finding, Project } from '../model.js'
import { inspect, isCode, withoutBom } from '../semantic/compiler.js'
import { typeImport, walk } from '../semantic/declarations.js'
import { guarded } from '../semantic/edits.js'
import { resolutionHints } from '../semantic/resolution.js'
import { InstalledProof, supported, type Provider } from './packages.js'

const factories = new Set(
  (
    'any array bigint boolean catch custom date discriminatedUnion email enum file function instanceof ' +
    'intersection json keyof lazy literal looseObject looseRecord map nan nativeEnum never null nullable ' +
    'nullish number object optional partialRecord pipe preprocess promise readonly record set strictObject ' +
    'string symbol templateLiteral transform tuple undefined union unknown url uuid void xor'
  ).split(' '),
)
const helpers = new Map([
  ['coerce', new Set(['bigint', 'boolean', 'date', 'number', 'string'])],
  ['iso', new Set(['date', 'datetime', 'duration', 'time'])],
])

interface Input {
  path: string
  provider: Provider
  module: string
  line: number
  members: string[]
  edits: Edit[]
}
export interface ImportCandidate {
  id: string
  name: string
  files: { path: string; line: number; module: string; version: string; members: string[] }[]
}

// Count runtime aggregates before checking individual uses. A second binding
// that escapes through reflection must keep the whole file under review.
function aggregates(source: ts.SourceFile) {
  let count = 0
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    const name = statement.moduleSpecifier.text
    const clause = statement.importClause
    if (!clause || !supported.has(name) || clause.phaseModifier === ts.SyntaxKind.TypeKeyword) continue
    const zod = name.split('/')[0] === 'zod'
    if (clause.name && zod) count++
    const binding = clause.namedBindings
    if (!binding) continue
    if (ts.isNamespaceImport(binding)) count++
    else
      for (const s of binding.elements) {
        if (s.isTypeOnly) continue
        const imported = (s.propertyName ?? s.name).text
        if (zod ? imported === 'z' || imported === 'default' : imported === 'icons') count++
      }
  }
  return count
}

function named(node: ts.ImportDeclaration, provider: string) {
  const part = node.importClause
  if (!part || part.phaseModifier || node.attributes) return
  const bindings = part.namedBindings
  if (provider === 'zod' && bindings && !part.name && ts.isNamespaceImport(bindings))
    return { id: bindings.name, range: bindings, single: false }
  if (!bindings && part.name && provider === 'zod') return { id: part.name, range: part, single: true }
  if (!bindings || part.name || !ts.isNamedImports(bindings)) return
  const wanted = provider === 'zod' ? 'z' : 'icons'
  const specifiers = bindings.elements.filter(
    (e) => !typeImport(e.name) && (e.propertyName ?? e.name).text === wanted,
  )
  if (specifiers.length !== 1) return
  return { id: specifiers[0].name, range: specifiers[0], single: false }
}

function direct(call: ts.Node) {
  return ts.isCallExpression(call.parent) && call.parent.expression === call && !call.parent.questionDotToken
}

/** In an import-equals alias, a QualifiedName can survive type erasure. */
function typeReference(node: ts.Identifier, path: string) {
  const parent = node.parent
  if (!ts.isQualifiedName(parent) || parent.left !== node || !/\.[cm]?tsx?$/i.test(path)) return false
  let head: ts.Node = parent
  while (ts.isQualifiedName(head.parent)) head = head.parent
  return !ts.isImportEqualsDeclaration(head.parent)
}

/** Lift a single, adjacent top-level binding pattern into the import. Leave
 * namespace types as namespace types. No code may run before the binding. */
function destructured(
  path: string,
  source: ts.SourceFile,
  bom: number,
  decl: ts.ImportDeclaration,
  provider: Provider,
  specifier: string,
  binding: ts.NamespaceImport,
): Input | undefined {
  const index = source.statements.indexOf(decl)
  if (index < 0 || source.statements.slice(0, index).some((s) => !ts.isImportDeclaration(s))) return
  const next = source.statements[index + 1]
  if (
    !next ||
    !ts.isVariableStatement(next) ||
    next.modifiers?.length ||
    guarded(source, next) ||
    !(next.declarationList.flags & ts.NodeFlags.Const) ||
    next.declarationList.declarations.length !== 1 ||
    source.text.slice(decl.end, next.getStart(source)).trim() ||
    /\/\*|\/\//.test(next.getText(source))
  )
    return
  const assignment = next.declarationList.declarations[0]
  const init = assignment.initializer
  if (
    !init ||
    !ts.isIdentifier(init) ||
    init.text !== binding.name.text ||
    assignment.type ||
    !ts.isObjectBindingPattern(assignment.name) ||
    !assignment.name.elements.length
  )
    return
  const names = new Map<string, ts.Identifier>()
  for (const element of assignment.name.elements) {
    if (
      !ts.isBindingElement(element) ||
      element.dotDotDotToken ||
      element.initializer ||
      element.propertyName ||
      !element.name ||
      !ts.isIdentifier(element.name) ||
      element.name.text !== element.name.getText(source) ||
      !factories.has(element.name.text) ||
      names.has(element.name.text)
    )
      return
    names.set(element.name.text, element.name)
  }
  const references = new Set<string>()
  let typed = false,
    bad = false
  walk(source, (node) => {
    if (bad) return
    // Decorator metadata may need a runtime import for a type annotation.
    if (ts.isWithStatement(node) || ts.isDecorator(node)) {
      bad = true
      return
    }
    if (!ts.isIdentifier(node) || node === binding.name || node === init) return
    if (node.text === 'eval' || node.text === 'Function') {
      bad = true
      return
    }
    const parent = node.parent
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return
    if (node.text === binding.name.text) {
      if (typeReference(node, path)) typed = true
      else bad = true
    }
    if (!names.has(node.text) || names.get(node.text) === node) return
    if (!direct(node) || node.getStart(source) < next.end) {
      bad = true
      return
    }
    references.add(node.text)
  })
  if (bad || references.size !== names.size) return
  const members = [...names.keys()]
  const quote = decl.moduleSpecifier.getText(source)
  const term = decl.getText(source).endsWith(';') ? ';' : ''
  const newline = source.text.includes('\r\n') ? '\r\n' : '\n'
  const typeLine = typed ? 'import type * as ' + binding.name.text + ' from ' + quote + term + newline : ''
  const replacement = typeLine + 'import { ' + members.join(', ') + ' } from ' + quote + term
  return {
    path,
    module: specifier,
    provider,
    line: source.getLineAndCharacterOfPosition(decl.getStart(source)).line + 1,
    members,
    edits: [{ path, start: decl.getStart(source) + bom, end: next.end + bom, replacement }],
  }
}

function iconRead(node: ts.PropertyAccessExpression) {
  const parent = node.parent
  return ts.isJsxOpeningLikeElement(parent) || ts.isJsxClosingElement(parent)
    ? parent.tagName === node
    : ts.isJsxExpression(parent) ||
        ts.isReturnStatement(parent) ||
        ts.isArrayLiteralExpression(parent) ||
        (ts.isVariableDeclaration(parent) && parent.initializer === node) ||
        (ts.isPropertyAssignment(parent) && parent.initializer === node) ||
        (ts.isCallExpression(parent) && parent.arguments.some((arg) => arg === node)) ||
        (ts.isArrowFunction(parent) && parent.body === node)
}

/** A file is all-or-nothing. Refuse shadows, escaped names, indirect references,
 * dynamic keys, edits through comments, writes and first-class schema factories. */
function propose(
  path: string,
  source: ts.SourceFile,
  bom: number,
  decl: ts.ImportDeclaration,
  provider: Provider,
  specifier: string,
): Input | undefined {
  const binding = named(decl, provider.name)
  if (!binding || guarded(source, decl) || /\/\*|\/\//.test(decl.getText(source))) return
  const { id, range, single } = binding
  if (single && !provider.defaultZod) return
  const local = id.text
  if (!/^[\w$]+$/.test(local) || id.getText(source) !== local) return
  const words = new Set<string>()
  const reads: { node: ts.PropertyAccessExpression; key: string }[] = []
  let typed = false,
    bad = false
  const zod = provider.name === 'zod'
  const needle = local.replaceAll('$', '\\$')
  if (new RegExp('/\\*\\*(?:(?!\\*/)[\\s\\S]){0,4096}(?<![\\w$])' + needle + '\\s*[.\\[]').test(source.text))
    return
  if (ts.isNamespaceImport(range)) return destructured(path, source, bom, decl, provider, specifier, range)
  walk(source, (node) => {
    if (bad) return
    if (ts.isWithStatement(node) || ts.isDecorator(node)) {
      bad = true
      return
    }
    if (!ts.isIdentifier(node)) return
    const parent = node.parent
    if (node.text === 'eval' || node.text === 'Function') {
      bad = true
      return
    }
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return
    // The exported side of an aliased import is not a local reference.
    if (ts.isImportSpecifier(parent) && parent.propertyName === node) return
    words.add(node.text)
    if (node === id || node.text !== local) return
    if (ts.isPropertyAssignment(parent) && parent.name === node) return
    if (zod && typeReference(node, path)) {
      typed = true
      return
    }
    if (
      !ts.isPropertyAccessExpression(parent) ||
      parent.expression !== node ||
      parent.questionDotToken ||
      !ts.isIdentifier(parent.name) ||
      !/^[\w$]+\s*\.\s*[\w$]+$/.test(parent.getText(source))
    ) {
      bad = true
      return
    }
    const key = parent.name.text
    if (zod) {
      const next = parent.parent
      if (
        !(factories.has(key) && direct(parent)) &&
        !(
          helpers.has(key) &&
          ts.isPropertyAccessExpression(next) &&
          next.expression === parent &&
          !next.questionDotToken &&
          helpers.get(key)!.has(next.name.text) &&
          direct(next)
        )
      ) {
        bad = true
        return
      }
    } else if (!provider.icons?.has(key) || !iconRead(parent)) {
      bad = true
      return
    }
    reads.push({ node: parent, key })
  })
  if (bad || !reads.length || reads.length > 2500) return
  const members = [...new Set(reads.map((r) => r.key))].sort(compare)
  const aliases = new Map<string, string>()
  const imports: string[] = []
  if (typed) imports.push('type z' + (local === 'z' ? '' : ' as ' + local))
  for (const key of members) {
    const prefix = zod
      ? local + key.charAt(0).toUpperCase() + key.slice(1)
      : words.has(key)
        ? 'Lucide' + key
        : key
    let alias = prefix
    for (let i = 2; words.has(alias); i++) alias = prefix + i
    aliases.set(key, alias)
    words.add(alias)
    imports.push(alias === key ? key : key + ' as ' + alias)
  }
  const crlf = source.text.includes('\r\n') ? '\r\n' : '\n'
  const interior = imports.join(', ')
  let replacement = interior
  if (single) replacement = '{ ' + interior + ' }'
  const solo =
    ts.isImportSpecifier(range) && ts.isNamedImports(range.parent) && range.parent.elements.length === 1
  if (interior.length > 72 && (single || solo)) {
    const lines = imports.map((s) => '  ' + s + ',').join(crlf)
    replacement = single ? '{' + crlf + lines + crlf + '}' : crlf + lines + crlf
  }
  const target = !single && solo && interior.length > 72 ? range.parent : range
  if (target !== range) replacement = '{' + replacement + '}'
  const edit = (node: ts.Node, replacement: string) => ({
    path,
    start: node.getStart(source) + bom,
    end: node.end + bom,
    replacement,
  })
  return {
    path,
    provider,
    module: specifier,
    members,
    line: source.getLineAndCharacterOfPosition(decl.getStart(source)).line + 1,
    edits: [
      edit(target, replacement),
      ...reads.reverse().map(({ node, key }) => edit(node, aliases.get(key)!)),
    ],
  }
}

/** An installed package is insufficient evidence if the application resolves
 * the same specifier to a local module. Never execute a resolver or config. */
function redirects(project: Project) {
  const hints = resolutionHints(project)
  const result = new Set<string>()
  for (const name of supported) {
    if (!hints.resolve(name).next().done) result.add(name)
  }
  const local = /^(?:(?:.*\/)?)(zod(?:\/(?:v4|v4\/mini|mini))?|lucide-react)(?:\/index)?\.[cm]?[jt]sx?$/i
  for (const file of project.files) {
    const target = local.exec(file.path)?.[1]?.toLowerCase()
    if (target) result.add(target)
    if (
      !file.text ||
      !/(?:^|\/)(?:(?:vite|vitest|rollup|webpack|esbuild|rspack|nuxt|next)\.config\.[cm]?[jt]s|package\.json)$/i.test(
        file.path,
      )
    )
      continue
    // Inspect common aliases without assuming a config can be evaluated safely.
    const manifest = file.path.endsWith('package.json')
    if (manifest) {
      try {
        const { name, browser, alias } = JSON.parse(file.text.replace(/^\uFEFF/, ''))
        for (const specifier of supported) {
          if (
            specifier.split('/')[0] === name ||
            [browser, alias].some((map) => map && typeof map === 'object' && Object.hasOwn(map, specifier))
          )
            result.add(specifier)
        }
      } catch {
        for (const name of supported) result.add(name)
      }
    } else if (/\b(?:alias|resolveId|onResolve)\b/.test(file.text)) {
      for (const specifier of supported)
        if (file.text.includes(specifier.split('/')[0])) result.add(specifier)
    }
  }
  return result
}

export async function planImports(project: Project, signal?: AbortSignal) {
  const installed = new InstalledProof(project.root)
  const inputs = new Map<string, string>()
  const groups = new Map<string, Input[]>()
  const skipped: { path: string; reason: string }[] = []
  for (const file of project.files) {
    if (
      !file.protected &&
      file.text &&
      isCode(file.path) &&
      /['"](?:zod(?:\/(?:v4|mini|v4\/mini))?|lucide-react)['"]/.test(file.text)
    )
      inputs.set(file.path, file.text)
  }
  if (inputs.size)
    await inspect(inputs, async (program, issues) => {
      const remapped = redirects(project)
      const invalid = new Set(issues.map((i) => i.path))
      for (const [path, text] of inputs) {
        signal?.throwIfAborted()
        const source = await program.getSourceFile(path)
        if (!source || source.text !== withoutBom(text) || invalid.has(path) || source.isDeclarationFile) {
          skipped.push({ path, reason: 'Syntax or binding could not be established.' })
          continue
        }
        if (aggregates(source) > 1) {
          skipped.push({ path, reason: 'Multiple aggregate imports require manual review.' })
          continue
        }
        const candidates: Input[] = []
        for (const decl of source.statements) {
          if (!ts.isImportDeclaration(decl) || !ts.isStringLiteral(decl.moduleSpecifier)) continue
          const specifier = decl.moduleSpecifier.text
          if (!supported.has(specifier) || !named(decl, specifier.split('/')[0])) continue
          if (remapped.has(specifier)) {
            skipped.push({
              path,
              reason: 'Project configuration or local sources may redirect ' + specifier + '.',
            })
            continue
          }
          const proof = await installed.get(path, specifier)
          if (!proof) {
            skipped.push({
              path,
              reason: 'No supported local installation or re-export evidence for ' + specifier + '.',
            })
            continue
          }
          const item = propose(path, source, text.length - source.text.length, decl, proof, specifier)
          if (!item) {
            skipped.push({ path, reason: 'Unverified, dynamic or indirect ' + specifier + ' member access.' })
            continue
          }
          const provider = await installed.bind(proof, item.members)
          if (!provider) {
            skipped.push({
              path,
              reason: 'Unsupported or incomplete implementation evidence for ' + specifier + '.',
            })
            continue
          }
          candidates.push({ ...item, provider })
        }
        for (const item of candidates) {
          const name = item.provider.name
          const list = groups.get(name) ?? []
          list.push(item)
          groups.set(name, list)
        }
      }
    })
  const candidates: Finding[] = []
  const details: ImportCandidate[] = []
  for (const [name, items] of groups) {
    // All callers of one aggregate import must move together. Testing them
    // individually would miss the last reference keeping the bundle alive.
    const edits = items.flatMap((item) => item.edits)
    const id = digest(JSON.stringify([name, items.map((x) => [x.provider.hash, x.module]), edits])).slice(
      0,
      12,
    )
    candidates.push({
      id,
      rule: 'bundle.named-imports',
      name,
      kind: 'code',
      risk: 'safe',
      path: items[0].path,
      line: items[0].line,
      title: 'Import individual ' + name + ' members',
      bytes: 0,
      edits,
      evidence: ['Requires independent before/after build measurements.'],
    })
    details.push({
      id,
      name,
      files: items.map(({ path, provider, members, line, module }) => ({
        path,
        line,
        module,
        version: provider.version,
        members,
      })),
    })
  }
  return { candidates, details, skipped }
}
