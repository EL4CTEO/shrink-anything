import type { Node } from 'web-tree-sitter'
import type { Project, Proposal } from '../model.js'
import { visitSyntax, type SyntaxVisitor } from '../languages/parser.js'
import { CloneIndex } from './clones.js'
import { simplifyBranch, simplifyFunction } from './simplify.js'
import { field, functionName, functions } from './syntax.js'

// Some grammar versions miss TypeScript variance annotations. Only tolerate
// errors confined to these type parameters, never analyze an incomplete body.
function varianceOnly(root: Node) {
  const pending = [root]
  while (pending.length) {
    const node = pending.pop()!
    if (node.isMissing) return false
    if (node.isError) {
      const parent = node.parent
      if (
        parent?.type === 'type_parameters' &&
        (/^(in|out)$/.test(node.text) || /^(in|out)$/.test(node.previousNamedSibling?.text ?? ''))
      )
        continue
      if (parent?.type === 'type_parameter' && /^(in|out)\s+\w/.test(parent.text)) continue
      return false
    }
    for (const child of node.children) if (child?.hasError) pending.push(child)
  }
  return true
}

/** Suggestions are review-only. A syntax match does not establish equivalence. */
export async function analyzeReductions(project: Project): Promise<Proposal[]> {
  const clones = new CloneIndex()
  const suggestions: Proposal[] = []
  const files = project.files.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  for (const { path, text, protected: protectedFile } of files) {
    if (protectedFile || !text || /\.d\.[cm]?ts$/i.test(path) || /\.(?:css|r|rscript|ps1|psm1)$/i.test(path))
      continue
    let visiting = false
    const visitor: SyntaxVisitor = (grammar, root) => {
      if (root.hasError && !((grammar === 'typescript' || grammar === 'tsx') && varianceOnly(root))) {
        throw new Error('Incomplete syntax tree')
      }
      visiting = true
      const language = ['javascript', 'typescript', 'tsx'].includes(grammar) ? 'ecma' : grammar
      const simplify = language === 'ecma' || language === 'python'
      const kinds = simplify ? [...functions, 'if_statement'] : functions
      for (const node of root.descendantsOfType(kinds)) {
        if (!node || node.hasError) continue
        if (node.type === 'if_statement') {
          const proposal = simplifyBranch(node, path, language === 'python')
          if (proposal) suggestions.push(proposal)
          continue
        }
        const body = field(node, 'body')
        if (!body) continue
        const name = functionName(node)
        if (!name || name.length > 120 || name.includes('\n')) continue
        const location = { path, name, line: node.startPosition.row + 1 }
        clones.collect(language, node, body, location)
        if (simplify) {
          const proposal = simplifyFunction(node, body, location)
          if (proposal) suggestions.push(proposal)
        }
      }
    }
    try {
      await visitSyntax(path, text, visitor, visitor)
    } catch (error) {
      if (visiting && !(error instanceof WebAssembly.RuntimeError)) throw error
      // The language analyzer already reports incomplete non-ECMAScript files.
      if (visiting || /\.[cm]?[jt]sx?$/i.test(path))
        project.warnings.push(`${path}: parser could not complete reduction analysis.`)
    }
  }
  return [...clones.proposals(), ...suggestions].sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0))
}
