import type { Node } from 'web-tree-sitter'
import type { Declaration } from '../declarations.js'
import type { SourceLanguage } from '../registry.js'

// CSS has no visibility modifier. Limit opt-in edits to an explicit private
// naming convention, retaining both leading hyphens in the reference key.
const privateName = /^--_[a-zA-Z][a-zA-Z0-9]*(?:[-_][a-zA-Z0-9]+)*$/

export function* cssDeclarations(root: Node): Generator<Declaration> {
  if (root.type !== 'stylesheet' || root.hasError) return
  for (const node of root.descendantsOfType('declaration')) {
    const property = node?.firstNamedChild
    if (!node || property?.type !== 'property_name' || !privateName.test(property.text)) continue
    yield { node, end: node.endIndex, name: property.text, kind: 'constant' }
  }
}

// CSSOM enumeration and constructed or escaped tokens can hide uses even
// where the complete spelling never occurs outside the declaration.
const cssom =
  /\b(?:getComputedStyle|computedStyleMap|attributeStyleMap|styleSheets|adoptedStyleSheets|CSSStyleDeclaration|CSSStyleSheet|cssRules|cssText|insertRule|replaceSync|registerProperty|getPropertyValue|getPropertyPriority|setProperty|removeProperty)\b|\.(?:set|get)Attribute\s*\(\s*['"]style['"]|\.style\s*(?:\[|\.\s*item\b)/i
const generated =
  /@(?:import|property|apply|plugin|value|custom-media)\b|:(?:global|export)\b|(?:^|[;{\s])composes\s*:|var\s*\(\s*(?:[$#@{\\]|['"])|(?<![\w-])--[\w-]*(?:\\|[$#@]?\{|['"\x60]\s*(?:\+|\.concat\b))|\\(?:0{0,4}2d|-|u002d|x2d)|&#(?:0*45|x0*2d);/i

export function cssDynamic(language: SourceLanguage, text: string): boolean {
  return language === 'css' && (cssom.test(text) || generated.test(text))
}

function literal(value: Node): boolean {
  // Keep URLs, functions, strings, multi-token values, CSS-wide keywords,
  // dependencies and priorities out of this intentionally small subset.
  switch (value.type) {
    case 'color_value':
      return /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(value.text)
    case 'integer_value':
    case 'float_value':
      return /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|%|vw|vh|vmin|vmax|ms|s|deg|turn|fr|pt|ch|ex)?$/i.test(
        value.text,
      )
    case 'plain_value':
      return (
        /^[a-z]+$/i.test(value.text) && !/^(?:inherit|unset|initial|revert|currentcolor)$/i.test(value.text)
      )
    default:
      return false
  }
}

export function cssPolicy(
  language: SourceLanguage,
  decl: Declaration,
  text: string,
  path: string,
): string | undefined {
  const { node, name } = decl
  if (
    language !== 'css' ||
    decl.kind !== 'constant' ||
    !privateName.test(name) ||
    !/\.css$/i.test(path) ||
    /(?:^|\/)(?:vendor|dist|public|generated|node_modules)\/|\.(?:min|module|generated)\.css$/i.test(path)
  )
    return
  const block = node.parent
  const rule = block?.parent
  const selector = rule?.firstNamedChild
  if (
    node.type !== 'declaration' ||
    node.firstNamedChild?.text !== name ||
    node.childCount !== 4 ||
    node.lastChild?.type !== ';' ||
    block?.type !== 'block' ||
    rule?.type !== 'rule_set' ||
    rule.parent?.type !== 'stylesheet' ||
    selector?.type !== 'selectors' ||
    selector.text !== ':root' ||
    selector.namedChildCount !== 1 ||
    selector.firstNamedChild?.type !== 'pseudo_class_selector'
  )
    return
  const value = node.namedChild(1)
  if (!value || !literal(value) || node.startPosition.row !== node.endPosition.row) return
  const start = text.lastIndexOf('\n', node.startIndex - 1) + 1
  const end = text.indexOf('\n', node.endIndex)
  if (
    !/^[\t ]*$/.test(text.slice(start, node.startIndex)) ||
    !/^[\t ]*\r?$/.test(text.slice(node.endIndex, end < 0 ? text.length : end))
  )
    return
  return 'Standalone literal custom property in a top-level :root rule. The --_ prefix signals a private token by convention.'
}
