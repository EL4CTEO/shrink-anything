import { basename, extname } from 'node:path'
import type { Node } from 'web-tree-sitter'
import type { Declaration } from '../declarations.js'
import type { SourceLanguage } from '../registry.js'

// Keep this independent of syntax recovery. Protected files and headers can
// manufacture names or change linkage in other translation units.
export function nativeDynamic(language: SourceLanguage, text: string): boolean {
  if (language === 'zig')
    return /@"|@(?:field|hasDecl|hasField|typeInfo|Type|export|extern|call|src|cImport|cDefine|cInclude|embedFile)\b|\basm\b/.test(
      text,
    )
  if (language !== 'c' && language !== 'cpp' && language !== 'objc') return false
  return (
    // Token pasting, alternative directive spellings, and line splicing.
    /##|%:|\?\?[=/]|\\[ \t]*\r?\n/.test(text) ||
    // A macro can change the meaning of an otherwise plain signature.
    /#[\t ]*(?:\/\*|define[\t ]*(?:\/\*|(?:static|inline|extern|void|bool|int|char|short|long|unsigned|signed|float|double)\b)|pragma\b(?![ \t]+once\b)|line\b|(?:include|import)\b(?![\t ]*["<]))/.test(
      text,
    ) ||
    /#[ \t]*(?:include|import)\b[ \t]*["<][^">\r\n]*\.(?:c|cpp|cc|cxx|m|mm)[">]/i.test(text) ||
    /\b(?:__COUNTER__|__LINE__|__builtin_LINE|source_location|_Pragma|__pragma|asm|__asm(?:__)?|dlsym|dlvsym|GetProcAddress|NSSelectorFromString|NSClassFromString|sel_registerName|sel_getUid|objc_msgSend|class_addMethod|method_setImplementation|performSelector)\b/.test(
      text,
    ) ||
    /\b(?:alias|ifunc|weakref|__alias__|__ifunc__)\s*\(/.test(text)
  )
}

const hooks =
  /^(?:w?main|w?WinMain|DllMain|UIApplicationMain|NSApplicationMain|SDL_main|mexFunction|load|initialize|init|fini|start|build|panic|setup|loop|test|reset_handler)$/i
const implicit =
  /^(?:JNI_|Java_|PyInit_|luaopen_|LLVMFuzzer|LLVMInitialize|ISR_|test_)|(?:_IRQHandler|_ISR|_Handler)$/
const simpleName = /^[A-Za-z][A-Za-z0-9_]*$/
const sources: Partial<Record<SourceLanguage, readonly string[]>> = {
  c: ['.c'],
  cpp: ['.C', '.cc', '.cpp', '.cxx'],
  objc: ['.m', '.mm'],
  zig: ['.zig'],
}

function cScalar(node: Node | null): boolean {
  return (
    !!node &&
    (node.type === 'primitive_type' || node.type === 'sized_type_specifier') &&
    /^(?:float|(?:long\s+)?double|void|bool|_Bool|unsigned|signed|(?:(?:unsigned|signed)\s+)?(?:char|short(?:\s+int)?|int|long(?:\s+long)?(?:\s+int)?))$/.test(
      node.text,
    )
  )
}

function zigScalar(node: Node | null): boolean {
  return (
    node?.type === 'builtin_type' &&
    /^(?:void|bool|[iu](?:size|[1-9]\d{0,4})|f(?:16|32|64|80|128))$/.test(node.text)
  )
}

function parameters(list: Node, zig: boolean): boolean {
  if (list.namedChildCount > 32) return false
  for (const param of list.namedChildren) {
    if (!param || param.type !== (zig ? 'parameter' : 'parameter_declaration')) return false
    const type = param.childForFieldName('type')
    const name = param.childForFieldName(zig ? 'name' : 'declarator')
    if (!zig && param.text === 'void' && list.namedChildCount === 1) continue
    if (name?.type !== 'identifier' || !simpleName.test(name.text)) return false
    if (param.childCount !== (zig ? 3 : 2) || type?.text === 'void') return false
    if (!(zig ? zigScalar(type) : cScalar(type))) return false
  }
  return true
}

// Explicitly allow simple scalar helpers. Directives, attributes, nested
// definitions, inline assembly, templates and Zig builtins stay in review.
const allowed = new Set([
  'compound_statement',
  'block',
  'expression_statement',
  'return_statement',
  'return_expression',
  'if_statement',
  'else_clause',
  'if_expression',
  'condition_clause',
  'conditional_expression',
  'parenthesized_expression',
  'binary_expression',
  'unary_expression',
  'call_expression',
  'argument_list',
  'number_literal',
  'integer',
  'float',
  'true',
  'false',
  'boolean',
  'identifier',
  'declaration',
  'init_declarator',
  'primitive_type',
  'sized_type_specifier',
  'variable_declaration',
])

function simpleBody(body: Node): boolean {
  const pending = [body]
  let remaining = 256
  while (pending.length) {
    const node = pending.pop()!
    if (--remaining < node.namedChildCount || !allowed.has(node.type)) return false
    if (node.type === 'call_expression') {
      const target = node.childForFieldName('function')
      if (target?.type !== 'identifier' || !simpleName.test(target.text) || /^[A-Z0-9_]+$/.test(target.text))
        return false
    }
    if (node.type === 'declaration' && !cScalar(node.childForFieldName('type'))) return false
    if (node.type === 'variable_declaration' && node.firstChild?.type !== 'const') return false
    for (const child of node.namedChildren) {
      if (!child) return false
      pending.push(child)
    }
  }
  return true
}

export function native(
  language: SourceLanguage,
  decl: Declaration,
  text: string,
  path: string,
): string | undefined {
  const { node, kind, name, end } = decl
  if (
    kind !== 'function' ||
    node.hasError ||
    node.isMissing ||
    end !== node.endIndex ||
    text[end - 1] !== '}'
  )
    return
  if (!simpleName.test(name) || name.includes('__') || hooks.test(name) || implicit.test(name)) return
  if (!sources[language]?.includes(extname(path))) return
  const body = node.childForFieldName('body')
  if (!body) return

  if (language === 'zig') {
    if (basename(path) === 'build.zig') return
    if (node.type !== 'function_declaration' || node.parent?.type !== 'source_file' || body.type !== 'block')
      return
    // pub, export, extern and inline are anonymous tokens in the Zig grammar.
    const [keyword, id, params, type] = node.children
    if (node.childCount !== 5 || keyword?.type !== 'fn' || id?.type !== 'identifier' || id.text !== name)
      return
    if (params?.type !== 'parameters' || !parameters(params, true) || !zigScalar(type) || !simpleBody(body))
      return
    const prev = node.previousNamedSibling
    if (prev?.type === 'comment' && /^\/\/[!/]/.test(prev.text)) return
    return 'This file-scope Zig function has a private scalar signature, a plain body and no export or calling convention.'
  }

  if (
    node.type !== 'function_definition' ||
    node.parent?.type !== 'translation_unit' ||
    body.type !== 'compound_statement'
  )
    return
  // Match the exact declarator, including unnamed tokens. An identifier buried
  // inside a pointer, qualified name or attributed wrapper is insufficient.
  const [storage, type, fn] = node.children
  if (node.childCount !== 4 || storage?.type !== 'storage_class_specifier' || storage.text !== 'static')
    return
  if (!cScalar(type) || fn?.type !== 'function_declarator' || fn.childCount !== 2) return
  const id = fn.childForFieldName('declarator')
  const params = fn.childForFieldName('parameters')
  if (id?.type !== 'identifier' || id.text !== name || params?.type !== 'parameter_list') return
  if (!parameters(params, false) || !simpleBody(body)) return
  return 'The file-scope static definition has internal linkage, a simple scalar signature and no attributes or directives.'
}
