import path from 'node:path'
import {
  API,
  JsxEmit,
  ModuleDetectionKind,
  ModuleKind,
  ModuleResolutionKind,
  ScriptTarget,
  type Program,
} from 'typescript/async'
import { createFileSystem } from 'typescript/fs'
import type { Change, Project } from '../model.js'

export const isCode = (name: string) => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(name)
export const withoutBom = (text: string) => text.replace(/^\uFEFF/, '')
const localPath = (name: string) => path.relative(process.cwd(), name).split(path.sep).join('/')

interface Issue {
  path: string
  line: number
  message: string
}

type Visitor<T> = (program: Program, issues: Issue[]) => Promise<T>
export type CompilerSession = <T>(inputs: Map<string, string>, visit: Visitor<T>) => Promise<T>

/** Reuse one compiler and its lazily decoded source files for a combined
 * semantic and entry-point scan. Never share across scans, revisions or
 * verification. Reject any attempt to reuse the snapshot with other text. */
export async function withCompiler<T>(
  project: Project,
  run: (session: CompilerSession) => Promise<T>,
): Promise<T> {
  const inputs = new Map<string, string>()
  for (const file of project.files)
    if (file.text !== null && isCode(file.path)) inputs.set(file.path, file.text)
  if (!inputs.size) return run(inspect)
  return inspect(inputs, async (program, issues) => {
    const session: CompilerSession = async (sources, visit) => {
      if (sources.size !== inputs.size) throw new Error('TypeScript source set changed during scan.')
      for (const [name, text] of sources)
        if (inputs.get(name) !== text) throw new Error('TypeScript source changed during scan: ' + name)
      return visit(program, issues)
    }
    return run(session)
  })
}

/** No tsconfig plugins, project code, host files or arbitrary module loaders.
 * TS strips a leading BOM from AST text but counts it in some offsets. Strip
 * it here and restore its width only when producing edits. */
export async function inspect<T>(
  inputs: Map<string, string>,
  visit: Visitor<T>,
  isolated = false,
): Promise<T> {
  const api = new API({ runExternalCode: false, useCaseSensitiveFileNames: true })
  try {
    const snapshot = await api.createSnapshot({
      fileSystem: createFileSystem(Array.from(inputs, ([file, text]) => [file, withoutBom(text)] as const)),
      createPrograms: [
        {
          rootFiles: [...inputs.keys()],
          compilerOptions: {
            allowJs: true,
            noEmit: true,
            noLib: true,
            types: [],
            jsx: JsxEmit.Preserve,
            module: ModuleKind.ESNext,
            moduleResolution: ModuleResolutionKind.Bundler,
            target: ScriptTarget.ESNext,
            moduleDetection: isolated ? ModuleDetectionKind.Force : ModuleDetectionKind.Auto,
          },
        },
      ],
    })
    const program = snapshot.operation.createdPrograms[0]
    const results = await Promise.all([program.getSyntacticDiagnostics(), program.getBindDiagnostics()])
    const issues = results.flatMap((list) =>
      list.map((diagnostic) => ({
        path: diagnostic.fileName ? localPath(diagnostic.fileName) : '',
        line: 1 + (diagnostic.startPosition?.line ?? 0),
        message: `TS${diagnostic.code} ${diagnostic.text}`,
      })),
    )
    return await visit(program, issues)
  } finally {
    await api.close()
  }
}

/** Compare diagnostic multisets so an existing error moving up a few lines
 * does not veto an unrelated edit. Analyze old and new copies in isolation. */
export async function checkSyntax(project: Project, changes: Change[]): Promise<string[]> {
  const originals = new Map(project.files.map((file) => [file.path, file.text]))
  const inputs = new Map<string, string>()
  for (const change of changes) {
    if (!isCode(change.path) || change.after === null) continue
    const before = originals.get(change.path)
    if (before != null) inputs.set('before/' + change.path, before)
    inputs.set('after/' + change.path, change.after.toString('utf8'))
  }
  if (!inputs.size) return []
  return inspect(
    inputs,
    async (_program, issues) => {
      const counts = new Map<string, number>()
      const result: string[] = []
      for (const issue of issues) {
        if (!issue.path.startsWith('before/')) continue
        const key = issue.path.slice(7) + '\0' + issue.message
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
      for (const issue of issues) {
        if (issue.path.startsWith('before/')) continue
        const file = issue.path.replace(/^after\//, '')
        const key = file + '\0' + issue.message
        const remaining = counts.get(key) ?? 0
        if (remaining > 0) counts.set(key, remaining - 1)
        else result.push(`${file}:${issue.line} ${issue.message}`)
      }
      return result
    },
    true,
  )
}
