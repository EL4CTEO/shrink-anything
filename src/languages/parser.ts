import { createRequire } from 'node:module'
import { extname } from 'node:path'
import { Language, Parser, type Node } from 'web-tree-sitter'
import { languageFor, type SourceLanguage } from './registry.js'

export type SyntaxLanguage = SourceLanguage | 'javascript' | 'typescript' | 'tsx'
export type SyntaxVisitor = (language: SyntaxLanguage, root: Node) => void

const require = createRequire(import.meta.url)
const cache = new Map<SyntaxLanguage, Promise<Language>>()
let initialized: Promise<void> | undefined

function grammar(language: SyntaxLanguage): Promise<Language> {
  // Luau analysis is limited to the Lua-compatible subset.
  if (language === 'luau') return grammar('lua')
  let pending = cache.get(language)
  if (!pending) {
    initialized ??= Parser.init()
    pending = initialized.then(() => {
      // Standalone grammars avoid Bash and Lua scanner bugs and recognize
      // additional TS and TSX constructs in Vue, Vite and Redux Toolkit.
      if (
        language === 'bash' ||
        language === 'lua' ||
        language === 'typescript' ||
        language === 'tsx' ||
        language === 'r' ||
        language === 'powershell'
      ) {
        return Language.load(require.resolve(`@lumis-sh/wasm-${language}/tree-sitter-${language}.wasm`))
      }
      const name = language === 'csharp' ? 'c_sharp' : language
      return Language.load(require.resolve(`tree-sitter-wasms/out/tree-sitter-${name}.wasm`))
    })
    cache.set(language, pending)
  }
  return pending
}

function syntaxLanguage(path: string): SyntaxLanguage | undefined {
  const extension = extname(path).toLowerCase()
  if (/^\.[cm]?jsx?$/.test(extension)) return 'javascript'
  if (/^\.[cm]?ts$/.test(extension)) return 'typescript'
  if (extension === '.tsx') return 'tsx'
  return languageFor(path)
}

/**
 * Visits a complete syntax tree synchronously. Trees own WASM memory and
 * their nodes must not escape the callback. Unsupported paths return false.
 * A separate recovery visitor can inspect partial trees for review-only rules.
 */
export async function visitSyntax(
  path: string,
  text: string,
  visitor: SyntaxVisitor,
  recover?: SyntaxVisitor,
): Promise<boolean> {
  const language = syntaxLanguage(path)
  if (!language) return false
  const loaded = await grammar(language)
  const parser = new Parser()
  try {
    parser.setLanguage(loaded)
    const deadline = performance.now() + 2_000
    // The PowerShell grammar requires a statement even in an empty script.
    // A blank script has no declarations. Give the parser a harmless comment.
    const source = language === 'powershell' && !text.trim() ? '# empty\n' : text
    const tree = parser.parse(source, null, { progressCallback: () => performance.now() > deadline })
    if (!tree) throw new Error('Parser did not produce a tree')
    try {
      const root = tree.rootNode
      const callback = root.hasError ? recover : visitor
      if (!callback) throw new Error('Incomplete syntax tree')
      callback(language, root)
      return true
    } finally {
      tree.delete()
    }
  } finally {
    parser.delete()
  }
}
