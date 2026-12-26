import type { Node } from 'web-tree-sitter'
import type { SourceLanguage } from './registry.js'

export interface Declaration {
  node: Node
  end: number
  name: string
  kind: 'function' | 'method' | 'type' | 'constant'
}

// Only concrete declarations. In particular, do not treat C prototypes,
// Python assignments to arbitrary names, or Go variable initializers as functions.
const nodeTypes: Record<SourceLanguage, string[]> = {
  python: ['function_definition', 'class_definition', 'assignment'],
  rust: ['function_item', 'const_item', 'struct_item', 'enum_item', 'trait_item', 'type_item', 'union_item'],
  go: ['function_declaration', 'method_declaration', 'type_spec', 'type_alias', 'const_spec'],
  java: [
    'method_declaration',
    'class_declaration',
    'interface_declaration',
    'record_declaration',
    'enum_declaration',
  ],
  kotlin: ['function_declaration', 'class_declaration', 'object_declaration'],
  csharp: [
    'method_declaration',
    'class_declaration',
    'interface_declaration',
    'struct_declaration',
    'record_declaration',
    'enum_declaration',
  ],
  c: ['function_definition'],
  cpp: ['function_definition'],
  php: [
    'function_definition',
    'method_declaration',
    'class_declaration',
    'interface_declaration',
    'trait_declaration',
    'enum_declaration',
  ],
  ruby: ['method', 'singleton_method', 'class', 'module'],
  swift: ['function_declaration', 'class_declaration', 'protocol_declaration'],
  dart: ['function_signature', 'class_definition', 'enum_declaration', 'mixin_declaration'],
  lua: ['function_declaration', 'function_definition'],
  luau: ['function_declaration', 'function_definition'],
  elixir: ['call'],
  bash: ['function_definition'],
  scala: ['function_definition', 'class_definition', 'object_definition', 'trait_definition'],
  objc: ['function_definition'],
  zig: ['function_declaration'],
  solidity: ['function_definition'],
  css: [],
  r: [],
  powershell: [],
}

const hooks: Partial<Record<SourceLanguage, RegExp>> = {
  python:
    /^(?:__.*__|setUp(?:Class|Module)?|tearDown(?:Class|Module)?|setup_module|teardown_module)$|^(?:test_|pytest_|visit_|do_|on_|handle_)/,
  go: /^(?:init|String|Error|MarshalJSON|UnmarshalJSON|ServeHTTP|Len|Less|Swap)$|^(?:Test|Benchmark|Fuzz|Example)/,
  java: /^(?:toString|equals|hashCode|compareTo|run|call|close|accept|apply|iterator|next|hasNext|finalize|clone|readObject|writeObject|readResolve|valueOf|values)$/,
  csharp:
    /^(?:Main|ToString|Equals|GetHashCode|Dispose|DisposeAsync|CompareTo|GetEnumerator|Configure|ConfigureServices|Invoke|InvokeAsync|Awake|Start|Update|FixedUpdate|LateUpdate|Reset)$|^On/,
  php: /^__|^(?:handle|boot|register|up|down|run)$/i,
  ruby: /^(?:initialize|to_s|inspect|each|call|method_missing|respond_to_missing|index|show|new|create|edit|update|destroy|perform|up|down|change)$/,
  swift: /^(?:body|hash|encode|makeBody|application|scene)$/,
  dart: /^(?:build|createState|initState|dispose|toString)$/,
  lua: /^(?:Init|Start|KnitInit|KnitStart|new|Destroy)$/,
  elixir: /^(?:start|init|child_spec|handle_call|handle_cast|handle_info|terminate)$/,
  bash: /^(?:usage|cleanup)$/,
}

function declaredName(language: SourceLanguage, node: Node): Node | null {
  switch (language) {
    case 'python':
      if (node.type === 'assignment') {
        if (node.parent?.parent?.type !== 'module') return null
        const left = node.childForFieldName('left')
        return left && /^[A-Z_][A-Z_0-9]+$/.test(left.text) ? left : null
      }
      break
    case 'c':
    case 'objc':
    case 'cpp': {
      let target = node.childForFieldName('declarator')
      while (target && target.type !== 'identifier') {
        target = target.childForFieldName('declarator') ?? target.childForFieldName('name')
      }
      return target
    }
    case 'kotlin':
      return (
        node.namedChildren.find((n) => n?.type === 'simple_identifier' || n?.type === 'type_identifier') ??
        null
      )
    case 'elixir': {
      const keyword = node.childForFieldName('target')?.text
      if (keyword !== 'defp' && keyword !== 'def') return null
      const args = node.namedChildren.find((n) => n?.type === 'arguments')
      let head = args?.firstNamedChild
      if (head?.type === 'binary_operator') head = head.childForFieldName('left')
      return head?.type === 'identifier' ? head : (head?.childForFieldName('target') ?? null)
    }
    case 'lua':
    case 'luau': {
      let name = node.childForFieldName('name')
      if (node.type === 'function_definition') {
        const list = node.parent
        const variables = list?.previousNamedSibling
        if (
          list?.type !== 'expression_list' ||
          list.namedChildCount !== 1 ||
          variables?.type !== 'variable_list' ||
          variables.namedChildCount !== 1
        )
          return null
        name = variables.firstNamedChild
      }
      return name?.childForFieldName('method') ?? name?.childForFieldName('field') ?? name
    }
  }
  return node.childForFieldName('name')
}

function kind(node: Node): Declaration['kind'] {
  if (/^(?:const_|assignment)/.test(node.type)) return 'constant'
  if (
    /^(?:class|interface|record|struct|enum|trait|type_|union|module|protocol|mixin|object_)/.test(node.type)
  )
    return 'type'
  const parent = node.parent?.type === 'decorated_definition' ? node.parent.parent : node.parent
  if (
    /method/.test(node.type) ||
    ['class_body', 'method_signature', 'field_declaration_list', 'template_body', 'contract_body'].includes(
      parent?.type ?? '',
    )
  )
    return 'method'
  if (node.type === 'function_definition' && parent?.parent?.type === 'class_definition') return 'method'
  if (node.type === 'function_item' && node.parent?.parent?.type === 'impl_item') return 'method'
  return 'function'
}

export function* declarations(language: SourceLanguage, root: Node): Generator<Declaration> {
  if (!nodeTypes[language].length) return
  const reserved = hooks[language === 'luau' ? 'lua' : language === 'kotlin' ? 'java' : language]
  for (const node of root.descendantsOfType(nodeTypes[language])) {
    if (!node) continue
    const name = declaredName(language, node)?.text
    if (!name || name === '_' || name === 'main' || reserved?.test(name)) continue
    if (!/^[_\p{ID_Start}][_\p{ID_Continue}]*$/u.test(name)) continue
    // A body's absence signals an abstract method, signature or external symbol.
    if (
      (node.type === 'method_declaration' ||
        (['go', 'zig'].includes(language) && node.type === 'function_declaration') ||
        (['scala', 'solidity'].includes(language) && node.type === 'function_definition')) &&
      !node.childForFieldName('body')
    )
      continue
    if (language === 'go' && node.type === 'const_spec' && node.childrenForFieldName('name').length !== 1)
      continue
    if (language === 'rust' && node.parent?.parent?.type === 'trait_item') continue
    let end = node.endIndex
    if (node.type === 'function_signature') {
      // Dart's signature and body are siblings, including for arrow bodies.
      const signature = node.parent?.type === 'method_signature' ? node.parent : node
      const body = signature.nextNamedSibling
      if (body?.type !== 'function_body') continue
      end = body.endIndex
    }
    // In 'local f = function ...', f belongs to the enclosing assignment.
    const owner =
      (language === 'lua' || language === 'luau') && node.type === 'function_definition'
        ? node.parent?.parent
        : node
    yield { node: owner ?? node, end, name, kind: kind(node) }
  }
}
