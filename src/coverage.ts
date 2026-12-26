import { languages, type SourceLanguage } from './languages/registry.js'
import { heading, pad, type Palette } from './display.js'

const rules: Record<SourceLanguage, string> = {
  python: 'Private module functions. Import reviews with --deep',
  go: 'Unexported functions. Import reviews with --deep',
  rust: 'Private free functions. Import reviews with --deep',
  java: 'Explicit private methods in plain classes',
  kotlin: 'Private functions and direct methods',
  csharp: 'Explicit private methods in plain classes',
  scala: 'Private class or object methods',
  c: 'Simple static functions in source files',
  cpp: 'Simple static functions in source files',
  objc: 'Static C helpers in implementation files',
  zig: 'Plain file-scope functions',
  php: 'Private methods in plain classes',
  ruby: 'Methods under explicit private visibility',
  swift: 'Private functions and direct methods',
  dart: 'Underscore-prefixed functions and methods',
  lua: 'Chunk-local function declarations',
  luau: 'Lua-compatible local declarations',
  elixir: 'Simple private defp declarations',
  bash: 'Underscore-prefixed helpers in standalone Bash or sh',
  solidity: 'Private pure or view helpers',
  css: 'Literal --_ tokens in top-level :root',
  powershell: 'Private or _-prefixed helpers in standalone .ps1 scripts',
  r: 'Dot-prefixed file-scope function bindings',
}
export function coverage() {
  const standard = new Set(['python', 'go', 'rust'])
  return [
    {
      name: 'JavaScript',
      extensions: ['js', 'jsx', 'mjs', 'cjs'],
      engine: 'compiler',
      edits: 'standard',
      check: 'Module-private declarations',
    },
    {
      name: 'TypeScript',
      extensions: ['ts', 'tsx', 'mts', 'cts'],
      engine: 'compiler',
      edits: 'standard',
      check: 'Private declarations and type-only imports',
    },
    ...Object.entries(languages).map(([key, { name, extensions }]) => ({
      name,
      extensions,
      engine: 'tree-sitter',
      edits: standard.has(key) ? 'standard' : 'deep',
      check: rules[key as SourceLanguage],
    })),
  ]
}
export function describeCoverage(p: Palette) {
  const rows = coverage()
  return [
    '',
    heading(p) + '    ' + rows.length + ' languages',
    '  Standard checks also run in deep mode. All edits need verification.',
    '',
    ...rows.map(
      (row) =>
        '  ' +
        pad(row.name, 16) +
        (row.edits === 'deep' ? p.accent('--deep    ') : p.muted('standard  ')) +
        row.check,
    ),
    '',
    '  Try  shrink-anything scan --deep --only code',
    '  JS and TS use compiler symbols. Other rules use syntax and references.',
    '  See docs/languages.md for supported constructs and limits.',
  ].join('\n')
}
