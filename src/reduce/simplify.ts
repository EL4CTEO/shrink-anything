import type { Node } from 'web-tree-sitter'
import type { Location, Proposal } from '../model.js'
import { blocks, field, named, parameters } from './syntax.js'

function single(node: Node) {
  const children = named(node)
  return children.length === 1 ? children[0] : null
}

function returned(node: Node | null): Node | null {
  if (node && blocks.has(node.type)) node = single(node)
  return node?.type === 'return_statement' ? single(node) : null
}

function forwarder(fn: Node, body: Node, location: Location): Proposal | undefined {
  if (
    !['function_declaration', 'function_expression', 'arrow_function', 'function_definition'].includes(
      fn.type,
    )
  )
    return
  if (
    ['arrow_function', 'function_expression'].includes(fn.type) &&
    fn.parent?.type !== 'variable_declarator'
  )
    return
  if (fn.parent?.type === 'variable_declarator' && field(fn.parent, 'type')) return
  if (fn.parent?.type === 'decorated_definition' || fn.parent?.parent?.type === 'class_definition') return
  if (field(fn, 'type_parameters') || field(fn, 'return_type') || fn.firstChild?.type === 'async') return

  const call = blocks.has(body.type) ? returned(body) : body
  // Only a callee and its arguments. Skip optional chains and type arguments.
  if (!call || !['call_expression', 'call'].includes(call.type) || call.childCount !== 2) return
  const callee = field(call, 'function')
  const args = field(call, 'arguments')
  if (callee?.type !== 'identifier' || !args || !['arguments', 'argument_list'].includes(args.type)) return
  const target = callee.text
  if (target === location.name || target === 'eval') return
  const params = parameters(fn)
  const values = named(args)
  if (params.length !== values.length) return
  for (const [i, param] of params.entries()) {
    const name = param.type === 'required_parameter' ? single(param) : param
    if (
      name?.type !== 'identifier' ||
      name.text === target ||
      values[i].type !== 'identifier' ||
      values[i].text !== name.text
    )
      return
  }
  return {
    ...location,
    rule: 'simplify.forwarder',
    kind: 'simplify',
    risk: 'review',
    bytes: Math.max(0, Buffer.byteLength(fn.text) - Buffer.byteLength(target)),
    title: `Check whether callers of ${location.name} can use ${target} directly`,
    evidence: [
      `The only operation returns ${target} with every parameter unchanged and in order.`,
      'Check public API promises, binding time, callback arguments and function identity before replacing the wrapper.',
    ],
  }
}

function temporary(body: Node, location: Location): Proposal | undefined {
  if (!blocks.has(body.type)) return
  const statements = named(body)
  const last = statements.at(-1),
    before = statements.at(-2)
  if (!last || !before) return
  const result = returned(last)
  if (result?.type !== 'identifier' || last.type !== 'return_statement') return
  if (!['lexical_declaration', 'expression_statement'].includes(before.type)) return
  const declaration = single(before)
  if (!declaration || !['variable_declarator', 'assignment'].includes(declaration.type)) return
  const variable = field(declaration, 'name') ?? field(declaration, 'left')
  const value = field(declaration, 'value') ?? field(declaration, 'right')
  if (variable?.type !== 'identifier' || variable.text !== result.text || !value) return
  if (field(declaration, 'type') || value.text.length > 80 || value.text.includes('\n')) return
  if (/function|class|lambda|assignment|yield|sequence/.test(value.type)) return
  const usages = body
    .descendantsOfType(['identifier', 'shorthand_property_identifier'])
    .filter((node) => node?.text === result.text)
  if (usages.length !== 2) return
  return {
    ...location,
    line: before.startPosition.row + 1,
    rule: 'simplify.return-temp',
    kind: 'simplify',
    risk: 'review',
    bytes: Math.max(
      0,
      Buffer.byteLength(before.text) + Buffer.byteLength(result.text) - Buffer.byteLength(value.text),
    ),
    title: `Consider returning the value of ${result.text} directly`,
    evidence: [
      'The final two statements introduce a local value and immediately return it. No other use was found in the body.',
      'Keep the name if it explains the result. Check grouping and any comments before inlining.',
    ],
  }
}

export function simplifyFunction(fn: Node, body: Node, location: Location) {
  return forwarder(fn, body, location) ?? temporary(body, location)
}

export function simplifyBranch(node: Node, path: string, python: boolean): Proposal | undefined {
  const condition = field(node, 'condition'),
    then = field(node, 'consequence')
  const alternative = field(node, 'alternative')
  if (!condition || !then || (alternative && alternative.type !== 'else_clause')) return
  const other = alternative ? single(alternative) : node.nextNamedSibling
  if (!other || (!alternative && other.type !== 'return_statement')) return
  // Keep the readable sequence of guard clauses in validators.
  if (!alternative && ['if_statement', 'comment'].includes(node.previousNamedSibling?.type ?? '')) return
  const common = { path, line: node.startPosition.row + 1, kind: 'simplify', risk: 'review' } as const
  if (alternative && then.text === other.text && named(then).length > 0) {
    return {
      ...common,
      rule: 'simplify.identical-branches',
      bytes: Buffer.byteLength(alternative.text),
      title: 'Review identical if and else branches',
      evidence: [
        'Both branches contain the same source text.',
        'Check for a missing case. If both outcomes are intentional, preserve any effects of evaluating the condition.',
      ],
    }
  }

  const yes = returned(then)?.type,
    no = returned(other)?.type
  if (!((yes === 'true' && no === 'false') || (yes === 'false' && no === 'true'))) return
  const expression = python
    ? yes === 'true'
      ? 'bool(condition)'
      : 'not (condition)'
    : yes === 'true'
      ? '!!(condition)'
      : '!(condition)'
  const original = Buffer.byteLength(node.text) + (alternative ? 0 : Buffer.byteLength(other.text))
  const shorter = Buffer.byteLength(expression.replace('condition', () => condition.text)) + 7
  return {
    ...common,
    rule: 'simplify.boolean-return',
    bytes: Math.max(0, original - shorter),
    title: 'Return the boolean result directly',
    evidence: [
      'The two paths return opposite boolean literals.',
      `Consider returning ${expression} to preserve boolean conversion. Check for comments and side effects.`,
    ],
  }
}
