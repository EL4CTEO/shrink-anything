import type { Node, Tree } from 'web-tree-sitter'
import type { Declaration } from '../declarations.js'
import type { SourceLanguage } from '../registry.js'

// A selector, generated member or low-level call may have no matching source
// identifier. Callers apply these guards to protected consumers as well.
export function mobileDynamic(language: SourceLanguage, text: string): boolean {
  switch (language) {
    case 'swift':
      return /#(?:selector|keyPath|externalMacro)\b|@(?:_dynamicReplacement|_silgen_name|dynamicMemberLookup|dynamicCallable|attached|freestanding)\b|\b(?:NSSelectorFromString|NSClassFromString|Selector|Mirror|class_getInstanceMethod|class_getClassMethod|method_exchangeImplementations|sel_registerName|dlsym)\s*\(/.test(
        text,
      )
    case 'dart':
      return /dart:mirrors\b|\b(?:noSuchMethod|reflect|reflectClass|reflectType|currentMirrorSystem|Symbol)\s*\(|\bpart\s+['"][^'"\r\n]*\.(?:g|gr|gen|freezed|mocks|chopper|config|generated)\.dart['"]/.test(
        text,
      )
    case 'solidity':
      return /\b(?:assembly|delegatecall|callcode|create2|codehash|runtimeCode|creationCode|selector)\b|\.\s*code\b|\babi\s*\.\s*encode(?:WithSignature|WithSelector|Call)\b|\bsalt\s*:|@custom:oz-upgrades/i.test(
        text,
      )
    default:
      return false
  }
}

const generated =
  /(?:^|\/)(?:generated|build|DerivedData|\.dart_tool|deploy|migrations?|scripts?|broadcast)\/|\.(?:g|gr|gen|generated|freezed|mocks|config|chopper|t|s)\.[^/]+$/i
const comments = ['comment', 'documentation_comment', 'multiline_comment', 'block_comment', 'line_comment']

function shape(node: Node) {
  return node.children.map((child) => child?.type).join(' ')
}

function attached(node: Node) {
  // Metadata can precede a comment and a blank line. Removing the next
  // signature would transfer that metadata to another declaration.
  let previous = node.previousNamedSibling
  while (previous?.type.endsWith('comment')) {
    if (previous.endPosition.row + 1 >= node.startPosition.row || /^(?:\/\/\/|\/\*\*)/.test(previous.text))
      return true
    previous = previous.previousNamedSibling
  }
  return previous?.type === 'annotation'
}

function plainSwiftOwner(body: Node) {
  const owner = body.parent
  if (
    body.type !== 'class_body' ||
    owner?.type !== 'class_declaration' ||
    owner.parent?.type !== 'source_file'
  )
    return false
  // Swift also parses extensions, actors and enums as class_declaration.
  if (!/^(?:modifiers )?(?:class|struct) type_identifier class_body$/.test(shape(owner))) return false
  const modifiers = owner.firstNamedChild
  return (
    modifiers?.type !== 'modifiers' ||
    modifiers.namedChildren.every(
      (item) => item && /^(?:private|fileprivate|internal|final)$/.test(item.text),
    )
  )
}

function swift({ node, name }: Declaration, text: string): string | undefined {
  const owner = node.parent
  if (node.type !== 'function_declaration' || !owner || text.includes('#if')) return
  const free = owner.type === 'source_file'
  if (!free && !plainSwiftOwner(owner)) return
  if (
    /^_*(?:main|init|deinit|subscript|callAsFunction|load|initialize|awakeFromNib|viewDidLoad|application|scene|body|encode|hash|setUp|tearDown|test.*)$/i.test(
      name,
    )
  )
    return
  const modifiers = node.firstNamedChild
  if (
    modifiers?.type !== 'modifiers' ||
    modifiers.firstNamedChild?.type !== 'visibility_modifier' ||
    modifiers.firstNamedChild.text !== 'private'
  )
    return
  if (modifiers.text !== 'private' && (free || !/^private\s+static$/.test(modifiers.text))) return
  if (
    node.childForFieldName('name')?.type !== 'simple_identifier' ||
    node.childForFieldName('default_value') ||
    node.descendantsOfType([
      'attribute',
      'macro_invocation',
      'type_parameters',
      'type_constraints',
      'parameter_modifiers',
    ]).length ||
    node.childForFieldName('body')?.descendantsOfType(['function_declaration', 'class_declaration']).length
  )
    return
  return 'Explicitly private Swift function with a concrete body and no attributes, dynamic modifiers or inherited owner.'
}

function dart({ node, name, end }: Declaration, text: string): string | undefined {
  if (node.type !== 'function_signature' || !/^_[A-Za-z][A-Za-z0-9_]*$/.test(name)) return
  if (
    /^_(?:main|runApp|build|createState|initState|dispose|didChangeDependencies|didUpdateWidget|noSuchMethod|toString|hashCode|setUp|tearDown|test.*)$/i.test(
      name,
    )
  )
    return
  if (/\bpart\s+(?:of\b|['"])|^\s*part\b/m.test(text)) return
  const signature = node.parent?.type === 'method_signature' ? node.parent : node
  // An edit starts at function_signature. Never leave a wrapper's static
  // token (possibly on a separate line) or its annotations behind.
  if (signature.startIndex !== node.startIndex || signature.endIndex !== node.endIndex || attached(signature))
    return
  if (signature !== node) {
    const body = signature.parent
    const owner = body?.parent
    if (
      body?.type !== 'class_body' ||
      owner?.type !== 'class_definition' ||
      owner.parent?.type !== 'program' ||
      shape(owner) !== 'class identifier class_body'
    )
      return
  } else if (node.parent?.type !== 'program') return
  const body = signature.nextSibling
  if (
    body?.type !== 'function_body' ||
    body.endIndex !== end ||
    body.hasError ||
    text.slice(node.endIndex, body.startIndex).trim()
  )
    return
  const block = body.firstChild?.type === 'block' && body.childCount === 1
  const arrow = body.firstChild?.type === '=>' && body.lastChild?.type === ';'
  if ((!block && !arrow) || body.descendantsOfType([...comments, 'annotation', 'function_signature']).length)
    return
  if (
    !node.namedChildren.some((item) => item?.type === 'formal_parameter_list') ||
    node.descendantsOfType(['annotation', 'optional_formal_parameters', 'type_parameters']).length
  )
    return
  return 'The leading underscore makes this Dart function library-private. The edit covers its complete signature and body.'
}

// Index special owners once per parse. Keep only offsets, never AST nodes.
const fallbackBodies = new WeakMap<Tree, Set<number>>()

function acceptsFallback(body: Node) {
  let offsets = fallbackBodies.get(body.tree)
  if (!offsets) {
    offsets = new Set<number>()
    for (const entry of body.tree.rootNode.descendantsOfType('fallback_receive_definition')) {
      const owner = entry?.parent
      if (owner) offsets.add(owner.startIndex)
    }
    fallbackBodies.set(body.tree, offsets)
  }
  return offsets.has(body.startIndex)
}

function solidity({ node, name }: Declaration): string | undefined {
  const parent = node.parent
  const owner = parent?.parent
  if (
    node.type !== 'function_definition' ||
    parent?.type !== 'contract_body' ||
    !owner ||
    owner.parent?.type !== 'source_file' ||
    !/^(?:contract|library) identifier contract_body$/.test(shape(owner))
  )
    return
  const ownerName = owner.childForFieldName('name')?.text
  if (!ownerName || name === ownerName || /proxy|upgrade|beacon|diamond|facet/i.test(ownerName)) return
  if (
    /Callback$/i.test(name) ||
    /^_*(?:constructor|receive|fallback|init|initialize|reinitialize|authorizeUpgrade|implementation|proxiableUUID|supportsInterface|onERC\w+Received|tokensReceived|(?:before|after)TokenTransfer|onFlashLoan|setUp|run|test.*|invariant.*)$/i.test(
      name,
    )
  )
    return
  if (node.descendantsOfType('assembly_statement').length) return
  if (acceptsFallback(parent)) return
  const children = node.namedChildren
  if (
    !children.every(
      (child) =>
        child &&
        /^(?:identifier|parameter|visibility|state_mutability|return_type_definition|function_body)$/.test(
          child.type,
        ),
    )
  )
    return
  const visibility = children.filter((item) => item?.type === 'visibility')
  const state = children.filter((item) => item?.type === 'state_mutability')
  if (
    visibility.length !== 1 ||
    visibility[0]?.text !== 'private' ||
    state.length !== 1 ||
    !/^(?:pure|view)$/.test(state[0]!.text)
  )
    return
  return 'Private pure or view Solidity helper without modifiers or inheritance. Verify bytecode metadata and deployment addresses.'
}

export function mobile(
  language: SourceLanguage,
  decl: Declaration,
  text: string,
  path: string,
): string | undefined {
  const { node, end, name, kind } = decl
  if (kind !== 'function' && kind !== 'method') return
  if (generated.test(path) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return
  if (
    node.hasError ||
    node.isMissing ||
    node.childForFieldName('name')?.text !== name ||
    node.text !== text.slice(node.startIndex, node.endIndex) ||
    attached(node) ||
    node.descendantsOfType(comments).length
  )
    return
  if (language === 'dart') return dart(decl, text)
  const body = node.childForFieldName('body')
  if (
    body?.type !== 'function_body' ||
    body.firstChild?.type !== '{' ||
    body.lastChild?.type !== '}' ||
    body.endIndex !== node.endIndex ||
    end !== node.endIndex
  )
    return
  if (language === 'swift') return swift(decl, text)
  if (language === 'solidity') return solidity(decl)
}
