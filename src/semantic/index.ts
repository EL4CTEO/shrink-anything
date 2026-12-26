import type { Kind, Project, Proposal } from '../model.js'
import { inspect, isCode, withoutBom, type CompilerSession } from './compiler.js'
import type { ModuleFile } from './edits.js'
import { jsxFactories } from './jsx.js'
import { moduleFindings, moduleRequests } from './modules.js'
import { methodFindings } from './methods.js'
import { analyzeFile } from './reachability.js'

export { checkSyntax, withCompiler } from './compiler.js'

export async function analyzeSemantic(
  project: Project,
  kinds?: readonly Kind[],
  session: CompilerSession = inspect,
): Promise<Proposal[]> {
  const includeCode = !kinds || kinds.includes('code')
  const includeFiles = !kinds || kinds.includes('file')
  if (!includeCode && !includeFiles) return []
  const sources = new Map<string, string>()
  const protectedPaths = new Set<string>()
  const factories = includeCode ? jsxFactories(project) : new Set<string>()
  let complete = !project.warnings.length
  for (const file of project.files) {
    if (isCode(file.path)) {
      if (file.text === null) complete = false
      else sources.set(file.path, file.text)
      if (file.protected) protectedPaths.add(file.path)
    }
  }
  if (!sources.size) return []
  return session(sources, async (program, issues) => {
    const invalid = new Set(issues.map((issue) => issue.path))
    if (invalid.size) {
      complete = false
      project.warnings.push(
        `TypeScript skipped ${invalid.size} file(s) with syntax or binding errors: ${[...invalid].slice(0, 5).join(', ')}`,
      )
    }
    // Every source participates in the same compiler snapshot and diagnostics.
    // Protected files cannot contain candidates. Request their trees only
    // when the module graph or a private method needs cross-file evidence.
    const checker = includeCode ? program.getProject().checker : undefined
    const proposals: Proposal[] = []
    let links = includeFiles && complete ? new Map<ModuleFile, Set<string>>() : undefined
    async function load(paths: string[], role: 'targets' | 'consumers' | 'links') {
      const modules: ModuleFile[] = []
      // Bound the number of pending AST requests on large projects.
      for (let start = 0; start < paths.length; start += 32) {
        if (role === 'links' && (!links || !complete)) break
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
              !checker || role !== 'targets' || source.isDeclarationFile
                ? []
                : await analyzeFile(file, checker, factories)
            return { file, findings }
          }),
        )
        for (const result of results) {
          if (!result) continue
          modules.push(result.file)
          proposals.push(...result.findings)
          if (links && complete) {
            const requests = moduleRequests(result.file.source)
            if (requests) links.set(result.file, requests)
            else links = undefined
          }
        }
      }
      return modules
    }
    const paths = [...sources.keys()].filter((file) => !invalid.has(file))
    const targets = paths.filter((file) => !protectedPaths.has(file))
    const consumers = paths.filter((file) => protectedPaths.has(file))
    const modules = await load(targets, checker ? 'targets' : 'links')
    let consumed = false
    async function loadProtected() {
      consumed = true
      const files = await load(consumers, 'consumers')
      return complete ? files : undefined
    }
    if (checker)
      proposals.push(...(await methodFindings(modules, checker, proposals, complete, loadProtected)))
    if (!consumed && links && complete) await load(consumers, 'links')
    if (links && complete) proposals.push(...moduleFindings(project, links))
    return proposals
  })
}
