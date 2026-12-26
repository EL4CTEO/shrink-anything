import type { Project, Proposal } from '../model.js'
import type { CompilerSession } from '../semantic/compiler.js'
import type { GraphOptions, GraphReport } from './types.js'

export type * from './types.js'
export { explainGraph } from './explain.js'

/** Read-only, serializable inspection of the supplied project snapshot. */
export async function inspectGraph(project: Project, options: GraphOptions = {}): Promise<GraphReport> {
  const { analyze } = await import('./analyze.js')
  return (await analyze(project, options)).report
}

/** Engine adapter. Like other analyzers, append coverage warnings to the scan. */
export async function analyzeGraph(
  project: Project,
  options: GraphOptions = {},
  session?: CompilerSession,
): Promise<Proposal[]> {
  const { analyze } = await import('./analyze.js')
  const { proposals, warnings } = await analyze(project, options, session)
  project.warnings.push(...warnings)
  return proposals
}
