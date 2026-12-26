import type { Node, Tree } from 'web-tree-sitter'
import type { Declaration } from '../declarations.js'
import type { SourceLanguage } from '../registry.js'

// Inspect raw text, including strings and protected files. Capturing a lookup
// primitive under another name is enough to make lexical use counts uncertain.
const luaRuntime =
  /\b(?:_G|_ENV|debug|getfenv|setfenv|getgenv|getrenv|getgc|getlocal|setlocal|getupvalue|setupvalue|getupvalues|sethook|load|loadfile|loadstring|dofile|rawget|rawset|getmetatable|setmetatable|newproxy)\b|\bstring\s*(?:\.|\[\s*['"])dump\b/
const shellRuntime =
  /\b(?:eval|source|trap|complete|compgen|compopt|autoload|enable|alias|unalias|bind|caller|shopt|typeset|declare|builtin|functions|BASH_SOURCE|BASH_ENV|BASH_COMMAND|BASH_LINENO|FUNCNAME|LINENO|PIPESTATUS|PROMPT_COMMAND|SHELLOPTS)\b|BASH_FUNC_|\bcommand\s+-[vV]|\btype\s|\$\{!|\$\?|\$_\b|\$\{[?_]\}|(?:^|[\s;&|()])\.\s/m
// Quoting, split flags or expansion can conceal -f or a lookup option.
const functionFlags = /\b(?:export|readonly|unset|command)[ \t]+[^\sA-Za-z_]/
const generatedCommand = /(?:^|[;&|({]|\b(?:then|do|else|if|while|until|time)\b)[ \t]*["']?(?:\$|\x60)/m

export function scriptDynamic(language: SourceLanguage, text: string): boolean {
  if (language === 'lua' || language === 'luau') return luaRuntime.test(text)
  if (language === 'bash')
    return shellRuntime.test(text) || functionFlags.test(text) || generatedCommand.test(text)
  return false
}

const luaHook = /^(?:main|init|setup|start|destroy|update|draw|cleanup|shutdown)$/i
const shellHook =
  /^_(?:main|init|setup|cleanup|usage|exit|finish|trap|complete|completion|precmd|preexec|chpwd|periodic|on_.+)$/i
const shellLibrary =
  /(?:^|\/)(?:profile\.d|completions?|bash_completion\.d|hooks?|plugins?|autoload|functions|aliases|lib|includes?)(?:\/|$)|(?:^|\/)(?:profile|bashrc|env|functions|aliases|completion)\.(?:sh|bash)$/i
const interpreter = /^#![ \t]*(?:\/(?:usr\/)?bin\/|\/usr\/bin\/env[ \t]+)(bash|sh)[ \t]*\r?\n/

function literalCommand(node: Node | null) {
  const word = node?.firstNamedChild
  if (word?.type === 'word' && /^[a-zA-Z0-9_./:+@-]+$/.test(word.text)) return word.text
}

// A shebang alone is common in sourced function libraries. Require a final
// executable statement and inspect every command position, including commands
// in retained functions. Quoting, concatenation and expansions can hide calls.
const executable = new WeakMap<Tree, boolean>()
function standalone(root: Node) {
  const cached = executable.get(root.tree)
  if (cached !== undefined) return cached
  let last = root.lastNamedChild
  while (last?.type === 'comment') last = last.previousNamedSibling
  const final = last?.type === 'command' && literalCommand(last.childForFieldName('name'))
  const ok =
    !!final &&
    !/^(?:set|shift|:|true|false|return|local|readonly|unset|export|umask)$/.test(final) &&
    root.descendantsOfType('command_name').every((command) => !!literalCommand(command))
  executable.set(root.tree, ok)
  return ok
}

export function script(
  language: SourceLanguage,
  decl: Declaration,
  text: string,
  path: string,
): string | undefined {
  const { node, name, kind } = decl
  const root = node.parent
  if (!root || root.hasError || kind !== 'function' || decl.end !== node.endIndex) return
  const identifier = node.childForFieldName('name')
  if (identifier?.text !== name) return
  if (language === 'lua' || language === 'luau') {
    if (
      root.type !== 'chunk' ||
      node.type !== 'function_declaration' ||
      node.firstChild?.type !== 'local' ||
      identifier.type !== 'identifier' ||
      /^(?:__|_[A-Z]|on[A-Z_])/.test(name) ||
      luaHook.test(name)
    )
      return
    // In Lua a newline does not end a call. Removing the declaration could
    // turn f() followed by (g)() into one chained call, even across comments.
    let next = node.nextNamedSibling
    while (next?.type === 'comment') next = next.nextNamedSibling
    if (next && text[next.startIndex] === '(') return
    return 'A chunk-local function with a plain identifier has no global or table binding.'
  }
  if (language !== 'bash' || root.type !== 'program' || node.type !== 'function_definition') return
  const shell = interpreter.exec(text)?.[1]
  const body = node.childForFieldName('body')
  if (
    !shell ||
    !/\.(?:bash|sh)$/i.test(path) ||
    shellLibrary.test(path) ||
    identifier.type !== 'word' ||
    !/^_[A-Za-z]\w*$/.test(name) ||
    shellHook.test(name) ||
    (shell === 'sh' && node.firstChild?.type === 'function') ||
    node.namedChildCount !== 2 ||
    body?.type !== 'compound_statement' ||
    body.firstChild?.type !== '{' ||
    body.lastChild?.type !== '}' ||
    !standalone(root)
  )
    return
  return 'An underscore-prefixed function in a standalone shell script has a plain body and no detected export or dynamic command lookup.'
}
