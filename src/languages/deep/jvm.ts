import type { Node } from 'web-tree-sitter'
import type { Declaration } from '../declarations.js'
import type { SourceLanguage } from '../registry.js'

// JVM and CLR APIs can select a member by a computed name or enumerate
// members without ever spelling the target identifier. Include protected
// callers and generated entry points in this conservative text check.
const reflectiveJvm =
  /\b(?:get(?:Declared)?(?:Methods?|Fields?|Constructors?)|MethodHandles?|MethodType|unreflect\w*|findVirtual|findStatic|findSpecial|privateLookupIn|ClassLoader|loadClass|ServiceLoader|KClass|KFunction|KCallable|callBy|declaredMember\w*|declaredFunctions|memberFunctions|memberExtensionFunctions|runtimeMirror|reflectMethod|typeOf|TermName|MethodSymbol|selectDynamic|applyDynamic|JvmMultifileClass|JvmName|annotationProcessor|AbstractProcessor|RegisterNatives)\b|\b(?:java\.lang|scala|kotlin)\s*\.\s*reflect\b|\bClass\s*\.\s*forName\b|\.\s*(?:members|functions|decls?|invoke|javaClass|kotlin)\b/
const reflectiveClr =
  /\b(?:Reflection|BindingFlags|MethodInfo|MemberInfo|MethodBase|Get(?:Runtime|Declared)?(?:Methods?|Members?|Constructors?)|InvokeMember|CreateDelegate|DynamicInvoke|DynamicDependency|DynamicallyAccessedMembers|Activator|TypeDescriptor|UnmanagedCallersOnly|JSInvokable|DllImport|LibraryImport|ISourceGenerator|IIncrementalGenerator|MonoBehaviour|ScriptableObject|SendMessage|BroadcastMessage|InvokeRepeating|StartCoroutine|dynamic)\b|\bExpression\s*\.\s*Call\b|^[\t ]*#(?:if|elif|define|line|pragma)\b/m
const escapedName = /\\(?:u+[0-9a-fA-F]{4}|U[0-9a-fA-F]{8})|[\u200b-\u200f\u202a-\u202e\u2060-\u206f]/

export function jvmDynamic(language: SourceLanguage, text: string): boolean {
  if (language === 'csharp') return reflectiveClr.test(text) || escapedName.test(text)
  if (language === 'java' || language === 'kotlin' || language === 'scala')
    return (
      reflectiveJvm.test(text) ||
      escapedName.test(text) ||
      (language === 'scala' && /\b(?:macro|quotes|Dynamic)\b/.test(text))
    )
  return false
}

// Serialization, lifecycle callbacks and implicit syntax such as foreach,
// await, collection initializers, Kotlin delegates and Scala comprehensions.
const lifecycle =
  /^(?:main|premain|agentmain|run|call|start|stop|setup|teardown|init|initialize|execute|load|close|destroy|dispose|disposeAsync|finalize|clone|toString|hashCode|getHashCode|equals|compareTo|valueOf|values|readObject|readObjectNoData|writeObject|readResolve|writeReplace|readExternal|writeExternal|awake|update|fixedUpdate|lateUpdate|reset|invoke|invokeAsync|configure|configureServices)$/i
const convention =
  /^(?:on|On|before|Before|after|After|test|Test|get|Get|set|Set|is|Is|shouldSerialize|ShouldSerialize)(?:[A-Z_]|$)|^(?:__|component\d+$)/
const implicit: Partial<Record<SourceLanguage, RegExp>> = {
  csharp:
    /^(?:Add|Select|SelectMany|Where|OrderBy|OrderByDescending|ThenBy|ThenByDescending|Join|GroupJoin|GroupBy|Cast|Deconstruct|MoveNext|MoveNextAsync|UnsafeOnCompleted|AppendLiteral|AppendFormatted|Slice|AwaitOnCompleted|AwaitUnsafeOnCompleted)$/,
  kotlin: /^(?:iterator|next|hasNext|provideDelegate|getValue|setValue|contains)$/,
  scala:
    /^(?:iterator|next|hasNext|apply|unapply|unapplySeq|copy|map|flatMap|withFilter|filter|foreach|isEmpty|productElement|productArity|canEqual|selectDynamic|applyDynamic|updateDynamic)$/,
}

// Java and Scala group modifier tokens. Kotlin wraps the visibility token
// inside a modifiers node. C# uses one modifier node per keyword.
function plainModifiers(node: Node, allowed: string[], requirePrivate = false) {
  const words: string[] = []
  for (const item of node.namedChildren) {
    if (item?.type === 'modifier') words.push(item.text)
    if (item?.type === 'modifiers') for (const token of item.children) words.push(token?.text ?? '')
  }
  return (
    (!requirePrivate || words.includes('private')) &&
    words.length === new Set(words).size &&
    words.every((word) => allowed.includes(word))
  )
}

function namespace(node: Node | null) {
  while (node?.type === 'declaration_list' && node.parent?.type === 'namespace_declaration')
    node = node.parent.parent
  if (node?.type === 'file_scoped_namespace_declaration') node = node.parent
  return node?.type === 'compilation_unit'
}

function plainOwner(language: SourceLanguage, node: Node, text: string) {
  const body = node.parent
  if (language === 'kotlin') {
    const root = body?.type === 'source_file' ? body : body?.parent?.parent
    let first = root?.firstNamedChild
    while (first?.type.endsWith('comment') || first?.type === 'shebang_line') first = first.nextNamedSibling
    if (first?.type === 'file_annotation') return false
    if (body?.type === 'source_file') return true
  }
  const owner = body?.parent
  if (!owner || !body || owner.hasError) return false
  // Reject registered types, inheritance, protocols, partial declarations,
  // anonymous classes, local classes, traits, companions and nested owners.
  if (
    /[@#]/.test(text.slice(owner.startIndex, body.startIndex)) ||
    owner.namedChildren.some(
      (item) =>
        item &&
        [
          'attribute_list',
          'annotation',
          'superclass',
          'super_interfaces',
          'base_list',
          'delegation_specifier',
          'extends_clause',
        ].includes(item.type),
    )
  )
    return false
  switch (language) {
    case 'java':
      return (
        body.type === 'class_body' &&
        owner.type === 'class_declaration' &&
        owner.parent?.type === 'program' &&
        plainModifiers(owner, ['public', 'final'])
      )
    case 'csharp':
      return (
        body.type === 'declaration_list' &&
        owner.type === 'class_declaration' &&
        namespace(owner.parent) &&
        plainModifiers(owner, ['public', 'internal', 'sealed', 'static'])
      )
    case 'kotlin':
      return (
        body.type === 'class_body' &&
        owner.parent?.type === 'source_file' &&
        ['class_declaration', 'object_declaration'].includes(owner.type) &&
        owner.children.some((n) => n?.type === 'class' || n?.type === 'object') &&
        plainModifiers(owner, ['public', 'private', 'internal', 'final'])
      )
    case 'scala':
      return (
        body.type === 'template_body' &&
        owner.parent?.type === 'compilation_unit' &&
        ['class_definition', 'object_definition'].includes(owner.type) &&
        !owner.children.some((n) => n?.type === 'case') &&
        plainModifiers(owner, ['private', 'final'])
      )
    default:
      return false
  }
}

function kotlinBody(node: Node, name: string) {
  // A receiver, e.g. String.trim(), occupies the name slot of this shape.
  // Keep extensions, generics, operator functions and scripts for review.
  if (
    node.type !== 'function_declaration' ||
    !plainModifiers(node, ['private'], true) ||
    node.child(1)?.type !== 'fun' ||
    node.child(2)?.type !== 'simple_identifier' ||
    node.child(2)?.text !== name ||
    node.child(3)?.type !== 'function_value_parameters'
  )
    return false
  const body = node.lastNamedChild
  if (body?.type !== 'function_body') return false
  return body.firstChild?.type === '='
    ? body.namedChildCount > 0
    : body.firstChild?.type === '{' && body.lastChild?.type === '}'
}

function plainBody(language: SourceLanguage, node: Node, name: string) {
  if (language === 'kotlin') return kotlinBody(node, name)
  const body = node.childForFieldName('body')
  if (!body || body.isMissing || node.childForFieldName('name')?.text !== name) return false
  switch (language) {
    case 'java':
      return (
        node.type === 'method_declaration' &&
        body.type === 'block' &&
        plainModifiers(node, ['private', 'static', 'final'], true)
      )
    case 'csharp':
      return (
        node.type === 'method_declaration' &&
        (body.type === 'block' || body.type === 'arrow_expression_clause') &&
        plainModifiers(node, ['private', 'static'], true) &&
        !node.descendantsOfType(['parameter_modifier', 'explicit_interface_specifier']).length
      )
    case 'scala':
      return (
        node.type === 'function_definition' &&
        plainModifiers(node, ['private', 'final'], true) &&
        node.children.some((n) => n?.type === '=') &&
        !node.descendantsOfType(['implicit', 'using', 'implicit_clause', 'using_clause']).length
      )
    default:
      return false
  }
}

export function jvm(
  language: SourceLanguage,
  decl: Declaration,
  text: string,
  path: string,
): string | undefined {
  const { node, name, kind } = decl
  if (
    (kind !== 'function' && kind !== 'method') ||
    node.hasError ||
    node.isMissing ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
    lifecycle.test(name) ||
    convention.test(name) ||
    implicit[language]?.test(name)
  )
    return
  if (language === 'kotlin' && !/\.kt$/i.test(path)) return
  if (/\.(?:g(?:\.i)?|designer|generated|assemblyinfo)\.cs$/i.test(path)) return
  if (!plainBody(language, node, name) || !plainOwner(language, node, text)) return
  if (
    node.descendantsOfType([
      'annotation',
      'marker_annotation',
      'attribute_list',
      'file_annotation',
      'class_declaration',
      'object_declaration',
      'class_definition',
      'object_definition',
      'object_literal',
      'class_body',
      'template_body',
    ]).length
  )
    return
  if (language === 'kotlin' && node.parent?.type === 'source_file')
    return 'This file-private Kotlin function has a concrete body, no receiver and no annotations.'
  return 'The method has explicit private visibility and a concrete body in a plain type, with no annotations or override modifiers.'
}
