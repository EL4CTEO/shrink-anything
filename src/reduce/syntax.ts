import type { Node } from 'web-tree-sitter'

export const functions = [
  'function_declaration',
  'function_expression',
  'arrow_function',
  'method_definition',
  'generator_function_declaration',
  'generator_function',
  'function_definition',
  'lambda',
  'function_item',
  'method_declaration',
  'method',
  'local_function_definition_statement',
  'function_definition_statement',
]
export const blocks = new Set(['statement_block', 'block', 'compound_statement', 'body_statement'])

export function named(node: Node): Node[] {
  return node.namedChildren.filter((child): child is Node => !!child && !child.isExtra)
}

export function field(node: Node, name: string) {
  return node.childForFieldName(name)
}

export function functionName(fn: Node): string | undefined {
  const direct = field(fn, 'name')
  if (direct) return direct.text
  const declarator = field(fn, 'declarator')
  if (declarator) return field(declarator, 'declarator')?.text
  const parent = fn.parent
  if (parent?.type === 'variable_declarator') return field(parent, 'name')?.text
  if (parent?.type === 'assignment') return field(parent, 'left')?.text
  if (parent?.type === 'pair') return field(parent, 'key')?.text
  return undefined
}

export function parameters(fn: Node): Node[] {
  const list = field(fn, 'parameters')
  if (list) return named(list)
  const single = field(fn, 'parameter')
  return single ? [single] : []
}

/** Leave destructuring and property shorthand literal. Names can carry public keys. */
export function identifier(parameter: Node): Node | null {
  if (parameter.type === 'identifier') return parameter
  if (
    ![
      'required_parameter',
      'optional_parameter',
      'typed_parameter',
      'default_parameter',
      'typed_default_parameter',
      'assignment_pattern',
    ].includes(parameter.type)
  )
    return null
  const name = field(parameter, 'pattern') ?? field(parameter, 'name') ?? parameter.firstNamedChild
  return name?.type === 'identifier' ? name : null
}
