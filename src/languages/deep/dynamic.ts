import type { Node, Tree } from 'web-tree-sitter'
import type { Declaration } from '../declarations.js'
import type { SourceLanguage } from '../registry.js'

// These are vetoes only. Even a match in a protected caller can make a
// project-wide search for literal names insufficient.
const lookups: Partial<Record<SourceLanguage, RegExp>> = {
  php: /\b(?:reflection\w*|method_exists|get_class_methods|get_defined_functions|is_callable|call_user_func(?:_array)?|forward_static_call(?:_array)?|eval|class_alias|register_shutdown_function|set_(?:error|exception)_handler|__call(?:Static)?|__invoke|__autoload|Closure\s*::\s*(?:bind|fromCallable))\b|(?:->|::)\s*[\x24{]|\$\w+\s*\(|\$\$|\\(?:x[\da-f]{2}|[0-7]{1,3}|u\{)|['"]\s*\.\s*['"]/i,
  ruby: /\b(?:__send__|send|public_send|method|methods|instance_method|instance_methods|public_method|private_methods|private_instance_methods|respond_to|respond_to_missing|method_missing|method_added|singleton_method_added|define_method|define_singleton_method|alias_method|remove_method|undef_method|module_function|class_eval|module_eval|instance_eval|class_exec|instance_exec|module_exec|eval|const_get|const_set|constantize|singleton_class|ObjectSpace|TracePoint|prepend|delegate|attr_accessor|attr_reader|attr_writer|before_action|after_action|around_action|ruby2_keywords)\b/,
  elixir:
    /\b(?:apply|function_exported|macro_exported|__info__|__before_compile__|__after_compile__|__using__|__on_definition__|use|import|require|defmacro|defmacrop|defdelegate|defimpl|defprotocol|defoverridable|defguardp?|quote|unquote|unquote_splicing|Module|Macro|Code|__ENV__)\b|@(?:on_load|before_compile|after_compile|on_definition|compile|behaviou?r)\b|:(?:erlang|rpc)\s*\./,
}

export function dynamicLookup(language: SourceLanguage, text: string): boolean {
  if (
    language === 'php' &&
    /\b(?:array_(?:map|filter|reduce|walk(?:_recursive)?)|u(?:a|k)?sort|preg_replace_callback(?:_array)?|register_tick_function|spl_autoload_register|call_user_method(?:_array)?)\s*\(/i.test(
      text,
    )
  )
    return true
  if (
    language === 'ruby' &&
    /\b(?:(?:private|protected|public)_)?(?:instance_)?methods?(?:_defined)?\b|\b(?:singleton_)?method_(?:removed|undefined)\b/.test(
      text,
    )
  )
    return true
  return lookups[language]?.test(text) ?? false
}

const implicit =
  /(?:^|\/)(?:bin|config|controllers?|models?|views?|plugins?|routes?|commands?|tasks?|jobs?|callbacks?|migrations?|initializers?|autoload|public|tests?|spec|fixtures?|scripts?|hooks?|middleware|providers?|observers?|listeners?)(?:\/|$)/i
const hook =
  /^(?:__|test_|before_|after_|around_|on_|handle_|setup|teardown|initialize|bootstrap|boot[A-Z_]|scope[A-Z_])|^(?:main|run|start|stop|register|validate|init|callback|perform|call|execute|shutdown|mount|terminate|invoke|configure)$/i
const methodName = (node: Node) => node.childForFieldName('name')?.text
const target = (node: Node) => node.childForFieldName('target')?.text

function php(owner: Node, result: Set<number>) {
  const className = methodName(owner)
  if (
    owner.type !== 'class_declaration' ||
    !className ||
    owner.namedChildren.some((n) => !n || !['final_modifier', 'name', 'declaration_list'].includes(n.type))
  )
    return
  const members = owner.childForFieldName('body')?.namedChildren
  if (
    !members ||
    members.some(
      (n) =>
        !n ||
        !['method_declaration', 'property_declaration', 'const_declaration', 'comment'].includes(n.type),
    )
  )
    return
  for (const node of members) {
    if (node?.type !== 'method_declaration') continue
    // Older runtimes recognize same-name constructors. Some frameworks
    // discover accessor methods by assembling the name from a field.
    const name = methodName(node)
    if (!name || name.toLowerCase() === className.toLowerCase() || /^(?:get|set)\w+Attribute$/i.test(name))
      continue
    const body = node.childForFieldName('body')
    const params = node.childForFieldName('parameters')
    const visibility = node.namedChildren.filter((n) => n?.type === 'visibility_modifier')
    if (
      visibility.length !== 1 ||
      visibility[0]?.text.toLowerCase() !== 'private' ||
      body?.type !== 'compound_statement' ||
      !body.namedChildCount ||
      !params ||
      node.namedChildren.some(
        (n) =>
          !n ||
          ![
            'visibility_modifier',
            'static_modifier',
            'name',
            'formal_parameters',
            'primitive_type',
            'compound_statement',
          ].includes(n.type),
      )
    )
      continue
    if (
      params.namedChildren.some(
        (n) =>
          n?.type !== 'simple_parameter' ||
          n.childForFieldName('default_value') ||
          n.namedChildren.some((part) => !part || !['primitive_type', 'variable_name'].includes(part.type)),
      )
    )
      continue
    if (
      body.descendantsOfType([
        'function_definition',
        'anonymous_function',
        'class_declaration',
        'attribute_list',
        'yield_expression',
        'comment',
      ]).length
    )
      continue
    result.add(node.id)
  }
}

const rubyHooks =
  /^(?:to_|_dump|_load|marshal_|deconstruct|init_with|encode_with|coerce|hash$|inspect$|each$|inherited$|extended$|included$|prepended$|freeze$|const_missing$)/

function ruby(owner: Node, result: Set<number>) {
  const name = owner.childForFieldName('name')
  if (
    owner.type !== 'class' ||
    name?.type !== 'constant' ||
    owner.childForFieldName('superclass') ||
    /^(?:BasicObject|Object|Class|Module|Kernel|String|Symbol|Array|Hash|Integer|Float|Numeric|Time|File|IO|Proc|Exception)$/.test(
      name.text,
    )
  )
    return
  // Ruby visibility changes in source order. A bare private directive
  // applies until a subsequent visibility change in this same class body.
  let hidden = false
  const members = owner.childForFieldName('body')?.namedChildren ?? []
  for (const node of members) {
    if (node?.type === 'comment') continue
    if (node?.type === 'identifier' && /^(?:private|protected|public)$/.test(node.text)) {
      hidden = node.text === 'private'
      continue
    }
    // Unknown class-body calls can change visibility, register callbacks
    // or generate more methods. Even earlier declarations are ambiguous.
    if (node?.type !== 'method') {
      result.clear()
      return
    }
    if (!hidden || rubyHooks.test(methodName(node) ?? '')) continue
    const body = node.childForFieldName('body')
    if (
      body?.type !== 'body_statement' ||
      !body.namedChildCount ||
      node.lastChild?.type !== 'end' ||
      node.childForFieldName('parameters')?.namedChildren.some((n) => n?.type !== 'identifier') ||
      body.descendantsOfType([
        'method',
        'singleton_method',
        'class',
        'module',
        'alias',
        'undef',
        'super',
        'yield',
        'comment',
      ]).length
    )
      continue
    result.add(node.id)
  }
}

function elixir(owner: Node, result: Set<number>) {
  const args = owner.namedChild(1)
  const block = owner.namedChild(2)
  if (
    owner.type !== 'call' ||
    target(owner) !== 'defmodule' ||
    owner.namedChildCount !== 3 ||
    args?.type !== 'arguments' ||
    args.namedChildCount !== 1 ||
    args.firstNamedChild?.type !== 'alias' ||
    block?.type !== 'do_block'
  )
    return
  const functions = new Map<string, Node>()
  for (const node of block.namedChildren) {
    if (node?.type === 'comment') continue
    // A module attribute can annotate the next definition. Macros,
    // generated functions and multi-clause heads need a manual review.
    if (node?.type !== 'call' || !['def', 'defp'].includes(target(node) ?? '')) return
    const head = node.namedChild(1)?.firstNamedChild
    const name = head?.type === 'identifier' ? head.text : head?.type === 'call' ? target(head) : undefined
    if (!name || functions.has(name)) return
    functions.set(name, node)
  }
  for (const node of functions.values()) {
    if (target(node) !== 'defp') continue
    const args = node.namedChild(1)
    const head = args?.firstNamedChild
    if (!head || !args || args.type !== 'arguments') continue
    if (head.type === 'call') {
      const params = head.namedChild(1)
      if (
        head.firstNamedChild?.type !== 'identifier' ||
        params?.type !== 'arguments' ||
        params.firstChild?.type !== '(' ||
        params.namedChildren.some((n) => n?.type !== 'identifier')
      )
        continue
    }
    let body = node.namedChild(2)
    if (body) {
      if (args.namedChildCount !== 1 || body.type !== 'do_block' || !body.namedChildCount) continue
    } else {
      const keywords = args.namedChild(1)
      const pair = keywords?.firstNamedChild
      if (
        args.namedChildCount !== 2 ||
        keywords?.type !== 'keywords' ||
        keywords.namedChildCount !== 1 ||
        pair?.type !== 'pair' ||
        pair.childForFieldName('key')?.text.trim() !== 'do:'
      )
        continue
      body = pair.childForFieldName('value')
    }
    if (!body || body.descendantsOfType(['sigil', 'comment', 'anonymous_function']).length) continue
    // A remote or imported macro can run at compile time in an unused body.
    if (
      [body, ...body.descendantsOfType('call')].some(
        (n) => n?.type === 'call' && !functions.has(target(n) ?? ''),
      )
    )
      continue
    result.add(node.id)
  }
}

// Cache only numeric node IDs for this live parse, never a syntax node.
const eligible = new WeakMap<Tree, Set<number>>()
function inspect(language: SourceLanguage, root: Node, text: string) {
  const result = new Set<number>()
  if (
    root.hasError ||
    dynamicLookup(language, text) ||
    /(?:@(?:Route|Inject|Component|Listener|Test|Method)\b|#\[)/i.test(text)
  )
    return result
  const owners = root.namedChildren.filter((n) => {
    if (n?.type === 'comment') return false
    if (
      language === 'php' &&
      n &&
      (n.type === 'php_tag' ||
        n.type === 'namespace_use_declaration' ||
        (n.type === 'namespace_definition' && !n.childForFieldName('body')) ||
        (n.type === 'declare_statement' && /^declare\s*\(\s*strict_types\s*=\s*1\s*\)\s*;$/.test(n.text)))
    )
      return false
    return true
  })
  const owner = owners[0]
  if (owners.length !== 1 || !owner) return result
  if (language === 'php') php(owner, result)
  if (language === 'ruby') ruby(owner, result)
  if (language === 'elixir') elixir(owner, result)
  return result
}

export function dynamic(
  language: SourceLanguage,
  decl: Declaration,
  text: string,
  path: string,
): string | undefined {
  if (
    !lookups[language] ||
    implicit.test(path) ||
    hook.test(decl.name) ||
    !/^[a-z_][a-zA-Z0-9_]*$/.test(decl.name) ||
    !(language === 'php' ? /\.php$/i : language === 'ruby' ? /\.rb$/i : /\.ex$/i).test(path)
  )
    return
  const { tree, id } = decl.node
  let ids = eligible.get(tree)
  if (!ids) {
    ids = inspect(language, tree.rootNode, text)
    eligible.set(tree, ids)
  }
  if (!ids.has(id)) return
  if (language === 'php')
    return 'Explicitly private PHP method on a named class without inheritance, traits or attributes.'
  if (language === 'ruby')
    return 'A bare private directive governs this Ruby instance method in a plain class.'
  return 'Single-clause Elixir defp in a named module with plain parameters and no generated definitions.'
}
