import type { Kind, Project, Proposal } from '../model.js'
import { inspect, isCode, withoutBom } from './compiler.js'
import type { ModuleFile } from './edits.js'
import { moduleFindings } from './modules.js'
import { methodFindings } from './methods.js'
import { analyzeFile } from './reachability.js'

export { checkSyntax } from './compiler.js'

export async function analyzeSemantic(project: Project, kinds?: readonly Kind[]): Promise<Proposal[]> {
  const includeCode = !kinds || kinds.includes('code')
  const includeFiles = !kinds || kinds.includes('file')
  if (!includeCode && !includeFiles) return []
  const sources = new Map<string, string>()
  const protectedPaths = new Set<string>()
  const factories = new Set(['React', 'h', 'Fragment', 'jsx', 'jsxs'])
  let complete = !project.warnings.length
  for (const file of project.files) {
    if (isCode(file.path)) {
      if (file.text === null) complete = false
      else sources.set(file.path, file.text)
      if (file.protected) protectedPaths.add(file.path)
    } else if (includeCode && file.text && /(?:ts|js)config[^/]*\.json$/i.test(file.path)) {
      for (const match of file.text.matchAll(
        /"(?:jsxFactory|jsxFragmentFactory|reactNamespace)"\s*:\s*"([\w$]+)/g,
      )) {
        factories.add(match[1])
      }
    }
  }
  if (!sources.size) return []
  return inspect(sources, async (program, issues) => {
    const invalid = new Set(issues.map((issue) => issue.path))
    if (invalid.size) {
      complete = false
      project.warnings.push(
        `TypeScript skipped ${invalid.size} file(s) with syntax or binding errors: ${[...invalid].slice(0, 5).join(', ')}`,
      )
    }
    // Both passes need diagnostics and protected consumers. Only code needs symbol lookups.
    const checker = includeCode ? program.getProject().checker : undefined
    const modules: ModuleFile[] = []
    const proposals: Proposal[] = []
    // Bound the number of pending AST requests on large projects. All files
    // use the same compiler snapshot and checker.
    const paths = [...sources.keys()].filter((file) => !invalid.has(file))
    for (let start = 0; start < paths.length; start += 32) {
      const results = await Promise.all(
        paths.slice(start, start + 32).map(async (path) => {
          const source = await program.getSourceFile(path)
          const text = sources.get(path)!
          if (!source || source.text !== withoutBom(text) || source.end !== source.text.length) {
            complete = false
            project.warnings.push(
              `TypeScript skipped ${path}: source text or offsets changed during parsing.`,
            )
            return
          }
          const file = { source, path, bom: text.length - source.text.length }
          const findings =
            !checker || protectedPaths.has(path) || source.isDeclarationFile
              ? []
              : await analyzeFile(file, checker, factories)
          return { file, findings }
        }),
      )
      for (const result of results) {
        if (!result) continue
        modules.push(result.file)
        proposals.push(...result.findings)
      }
    }
    if (checker)
      proposals.push(...(await methodFindings(modules, checker, protectedPaths, proposals, complete)))
    if (includeFiles && complete) proposals.push(...moduleFindings(project, modules))
    return proposals
  })
}
