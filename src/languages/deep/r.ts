import type { Node } from 'web-tree-sitter'
import type { Declaration } from '../declarations.js'
import type { SourceLanguage } from '../registry.js'

// R packages and the interpreter discover these hooks without a literal call.
const hook =
  /^\.(?:onLoad|onUnload|onAttach|onDetach|First|Last|packageName|DollarNames|S3method|S3MethodsTable|Internal|Primitive|C|Call|External2?|Fortran|Defunct|Deprecated|Random|Machine|Platform|Library|GlobalEnv)(?:\.|$)/i
const entry =
  /(?:^|\/)(?:scripts?|exec|demo|tests?|vignettes|inst|tools|hooks)(?:\/|$)|(?:^|\/)(?:app|server|ui|global|startup|zzz|onload|main|profile)\.(?:r|rscript)$/i

/** Match the entire assignment. Neither a member assignment nor a function
 * inside a block, conditional, factory call or another function is file scope. */
export function* rDeclarations(root: Node): Generator<Declaration> {
  if (root.type !== 'program' || root.hasError) return
  for (const node of root.namedChildren) {
    if (node?.type !== 'binary_operator') continue
    const operator = node.childForFieldName('operator')?.text
    if (operator !== '<-' && operator !== '=') continue
    const target = node.childForFieldName('lhs')
    const value = node.childForFieldName('rhs')
    if (target?.type !== 'identifier' || value?.type !== 'function_definition') continue
    const name = target.text
    if (!/^\.?\p{L}[\p{L}\p{N}._]*$/u.test(name) || hook.test(name)) continue
    yield { node, end: node.endIndex, name, kind: 'function' }
  }
}

export function rPolicy(
  language: SourceLanguage,
  decl: Declaration,
  text: string,
  path: string,
): string | undefined {
  if (language !== 'r' || decl.kind !== 'function' || decl.node.parent?.type !== 'program') return
  if (!decl.name.startsWith('.') || hook.test(decl.name) || entry.test(path) || /^\uFEFF?#!/.test(text))
    return
  // Keep the eligible form deliberately narrow. A factory can return a
  // closure capturing local state, and shorthand syntax needs separate review.
  if (decl.node.childForFieldName('operator')?.text !== '<-') return
  const fn = decl.node.childForFieldName('rhs')
  if (fn?.childForFieldName('name')?.text !== 'function') return
  if (decl.node.descendantsOfType('function_definition').length !== 1) return
  return 'A dot-prefixed file-scope helper is assigned directly to a function with no nested functions.'
}

// Check protected callers too. Merely capturing one of these functions can
// hide a later call behind an alias or a generated expression.
const lookup =
  /\b(?:get|get0|mget|getAnywhere|getFromNamespace|getExportedValue|getNamespace|asNamespace|getS3method|match\.fun|do\.call|exists|assign|delayedAssign|makeActiveBinding|eval|evalq|eval\.parent|eval_tidy|parse|quote|substitute|bquote|as\.(?:name|symbol|call|expression|function|formula|environment)|ls|objects|environment|parent\.frame|sys\.frame|globalenv|source|sys\.source|load|attach|save\.image|UseMethod|NextMethod|registerS3method|setMethod|setGeneric|setClass|sym|syms|ensym|ensyms|enquo|enquos|inject|exportPattern)\b/

// These callers use match.fun internally and accept computed names.
const indirect =
  /\b(?:[lsvmt]?apply|rapply|eapply|Map|Reduce|Filter|Find|Position|Vectorize|outer|sweep|aggregate|by|replicate)\s*\(/

export function rDynamic(language: SourceLanguage, text: string): boolean {
  return (
    language === 'r' &&
    (lookup.test(text) ||
      indirect.test(text) ||
      /:::|<<-|->>|\.GlobalEnv\b|\.(?:Call|External2?|C|Fortran)\s*\(|@(?:export|method|S3method)\b|\\(?:x[\da-fA-F]|[0-7]|[uU][\da-fA-F{])/.test(
        text,
      ))
  )
}
