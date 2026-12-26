import { parse } from 'node:path'
import type { Project, Proposal, SourceFile } from '../model.js'
import { declarations, type Declaration } from './declarations.js'
import { family, policy as deepPolicy, type Policy } from './deep/index.js'
import { visitSyntax } from './parser.js'
import { ReferenceIndex } from './references.js'
import { languageFor, languages, type SourceLanguage } from './registry.js'
import { filePolicy, removableRange, rustScope, uncertainty, type Range } from './safety.js'

interface Candidate extends Range {
  name: string
  kind: Declaration['kind']
  line: number
  reason: string
  edit?: Range
}

type PrivateFunction = Candidate & { edit: Range }

interface Unit {
  file: SourceFile
  language: SourceLanguage
  symbols: Candidate[]
  module?: string
}

const moduleLanguages = new Set<SourceLanguage>(['python', 'ruby', 'php', 'dart', 'lua', 'luau'])
const implicit =
  /(?:^|\/)(?:bin|scripts?|migrations?|config|commands?|plugins?|routes?|controllers?|models?|views?|tasks?|hooks?|initializers?|autoload|public|examples?)(?:\/|$)/i
const entry =
  /^(?:__.*__|main|index|app|application|run|start|setup|server|manage|conftest|settings|apps|admin|urls|views|models|routes|wsgi|asgi|signals|init|cli|bootstrap|artisan)$/i

function moduleName(language: SourceLanguage, file: SourceFile, text: string): string | undefined {
  if (!moduleLanguages.has(language) || implicit.test(file.path)) return
  const stem = parse(file.path).name
  if (entry.test(stem) || !/^[_\p{ID_Start}][_\p{ID_Continue}]+$/u.test(stem)) return
  if (/^\uFEFF?#!|\b__main__\b|\bmain\s*\(/.test(text)) return
  if (language === 'ruby' && file.ext !== '.rb') return
  return stem
}

async function parseUnit(
  file: SourceFile,
  language: SourceLanguage,
  text: string,
  extra?: Policy,
): Promise<Unit & { imports: Proposal[] }> {
  const symbols: Candidate[] = []
  let imports: Proposal[] = []
  await visitSyntax(file.path, text, (_, root) => {
    if (file.protected || (language === 'rust' && rustScope(root) === 'test')) return
    imports = extra?.imports?.(language, file, root) ?? []
    const policy = filePolicy(language, root, file.path, text)
    for (const declaration of extra?.declarations?.(root) ?? declarations(language, root)) {
      const { name, kind, node, end } = declaration
      const reasonForEdit =
        kind === 'method' || kind === 'function' || language === 'css'
          ? extra?.allow?.(language, declaration, text, file.path)
          : undefined
      const decision = reasonForEdit ? { safe: reasonForEdit } : policy(declaration)
      if ('skip' in decision) continue
      const edit = 'safe' in decision ? removableRange(text, node, end) : undefined
      const reason =
        'review' in decision
          ? decision.review
          : edit
            ? decision.safe
            : 'Attached comments, directives or adjacent statements require manual review.'
      symbols.push({
        name,
        kind,
        line: node.startPosition.row + 1,
        start: node.startIndex,
        end,
        reason,
        edit,
      })
    }
  })
  // Nested declarations cannot be two independently removable ranges.
  if (extra) {
    const editable = symbols.filter((s) => s.edit).sort((a, b) => a.start - b.start || b.end - a.end)
    let enclosing: Candidate | undefined
    for (const item of editable) {
      if (enclosing && item.start < enclosing.end) {
        delete item.edit
        delete enclosing.edit
        item.reason = enclosing.reason = 'Overlapping nested declarations need individual review.'
      }
      if (!enclosing || item.end > enclosing.end) enclosing = item
    }
  }
  return { file, language, symbols, module: moduleName(language, file, text), imports }
}

function findings(
  unit: Unit,
  index: ReferenceIndex,
  uncertain: string | undefined,
  multiple: boolean,
): Proposal[] {
  const { file, language, symbols, module } = unit
  const path = file.path
  const label = languages[language].name
  const folded = language === 'php' || language === 'powershell'
  const text = file.text!
  const result: Proposal[] = []
  const grouped = new Set<Candidate>()
  if (!uncertain) {
    const candidates = symbols.filter(
      (symbol): symbol is PrivateFunction =>
        (symbol.kind === 'function' || symbol.kind === 'method') && !!symbol.edit,
    )
    for (const group of index.privateGroups(path, text, candidates, folded, language)) {
      for (const symbol of group) grouped.add(symbol)
      const [primary, ...related] = group.map(({ line, name }) => ({ path, line, name }))
      const names = group
        .slice(0, 4)
        .map((fn) => fn.name)
        .join(', ')
      result.push({
        ...primary,
        related,
        kind: 'code',
        risk: 'safe',
        rule: language + '.unreachable-group',
        title: `Unreachable private ${label} functions: ${names}${group.length > 4 ? '…' : ''}`,
        evidence: [
          `Every scanned mention of these ${group.length} names lies inside the group.`,
          group[0].reason,
          'Remove the functions together to avoid leaving dangling references.',
        ],
        bytes: group.reduce((sum, { edit }) => sum + Buffer.byteLength(text.slice(edit.start, edit.end)), 0),
        edits: group.map(({ edit }) => ({ path, ...edit, replacement: '' })),
      })
    }
  }
  let possibleModule = multiple && !!module && symbols.length > 0
  for (const symbol of symbols) {
    if (grouped.has(symbol)) continue
    const { name, kind, line, start, end, edit, reason } = symbol
    const use = index.lookup(name, folded, path, start, end)
    if (possibleModule && (use.document || index.lookup(name, folded, path, 0, text.length).external)) {
      possibleModule = false
    }
    if (!use.seen || use.external) continue
    const safe = edit && !use.document && !uncertain
    const evidence = ['All mentions in scanned code and configuration fall inside this declaration.', reason]
    if (use.document) evidence.push('Mentioned in documentation: ' + use.document)
    if (uncertain) evidence.push(uncertain)
    result.push({
      kind: 'code',
      rule: language + '.unreferenced-' + kind,
      risk: safe ? 'safe' : 'review',
      path,
      line,
      name,
      title: 'Unreferenced ' + label + ' ' + kind + ' ' + name,
      evidence,
      bytes: Buffer.byteLength(safe ? text.slice(edit.start, edit.end) : text.slice(start, end)),
      ...(safe && { edits: [{ path, ...edit, replacement: '' }] }),
    })
  }
  if (possibleModule && module) {
    const mention = index.lookup(module, true, path, 0, text.length)
    if (!mention.external && !mention.document) {
      result.push({
        kind: 'file',
        rule: language + '.unreferenced-module',
        risk: 'review',
        path,
        line: 1,
        name: module,
        title: 'Possibly unused ' + label + ' module ' + module,
        bytes: file.bytes,
        evidence: [
          'No other scanned text file names this module or any of its detected declarations.',
          'Check entry points, dynamic loading, framework conventions and initialization before removing it.',
        ],
      })
    }
  }
  return result
}

export async function analyzeLanguages(project: Project, deep = false): Promise<Proposal[]> {
  const index = new ReferenceIndex()
  const units: Unit[] = []
  const counts = new Map<SourceLanguage, number>()
  const incomplete = uncertainty(project)
  const policies = new Map<SourceLanguage, Policy>()
  const imports: Proposal[] = []
  function block(language: SourceLanguage, message: string) {
    for (const member of family(language)) if (!incomplete.has(member)) incomplete.set(member, message)
  }
  if (deep) {
    for (const file of project.files) {
      if (
        /(?:^|\/)NAMESPACE$/i.test(file.path) &&
        (file.text === null ||
          /\b(?:exportPattern|S3method|exportMethods|exportClasses)\s*\(/.test(file.text))
      )
        block('r', 'R namespace patterns and method registration can expose private names.')
      const language = languageFor(file.path)
      if (!language) continue
      let policy = policies.get(language)
      if (!policy) policies.set(language, (policy = await deepPolicy(language)))
      if (file.text === null) block(language, 'An unreadable source file could contain references.')
      else if (policy.dynamic?.(language, file.text))
        block(language, 'Dynamic lookup or generated symbols can hide references in this project.')
    }
    const css = policies.get('css')
    if (css?.dynamic)
      for (const file of project.files) {
        if (
          !/^\.(?:[mc]?[jt]sx?|vue|svelte|astro|html?|ejs|hbs|jsx|php|erb|twig|liquid|scss|less|sass|mdx)$/.test(
            file.ext,
          )
        )
          continue
        if (file.text === null || css.dynamic('css', file.text)) {
          block('css', 'A template or script can look up CSS properties dynamically.')
          break
        }
      }
  }
  const skipped: string[] = []
  for (const file of project.files) {
    const language = languageFor(file.path)
    if (!language || !file.text || file.ext === '.pyi') continue
    if (!deep && (language === 'r' || language === 'powershell' || language === 'css')) continue
    counts.set(language, (counts.get(language) ?? 0) + 1)
    if (file.protected && !deep) continue
    try {
      const unit = await parseUnit(file, language, file.text, policies.get(language))
      if (file.protected) continue
      imports.push(...unit.imports)
      for (const { name } of unit.symbols) index.track(name, language === 'php' || language === 'powershell')
      if (unit.module) index.track(unit.module, true)
      units.push(unit)
    } catch {
      skipped.push(file.path)
      if (deep) block(language, 'A syntax tree in this language family could not be read completely.')
    }
  }
  if (skipped.length) {
    const warning =
      'Skipped declaration analysis for ' +
      skipped.length +
      ' unparsed file(s): ' +
      skipped.slice(0, 3).join(', ') +
      (skipped.length > 3 ? ', …' : '')
    if (!project.warnings.includes(warning)) project.warnings.push(warning)
  }
  index.scan(project)
  return imports.concat(
    units.flatMap((unit) =>
      findings(unit, index, incomplete.get(unit.language), counts.get(unit.language)! > 1),
    ),
  )
}
