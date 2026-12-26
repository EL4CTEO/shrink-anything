import { basename, extname } from 'node:path'

/** Machine identifiers are stable even where package names differ. */
export const languages = {
  python: { name: 'Python', extensions: ['py', 'pyw', 'pyi'] },
  rust: { name: 'Rust', extensions: ['rs'] },
  go: { name: 'Go', extensions: ['go'] },
  java: { name: 'Java', extensions: ['java'] },
  kotlin: { name: 'Kotlin', extensions: ['kt', 'kts'] },
  csharp: { name: 'C#', extensions: ['cs'] },
  c: { name: 'C', extensions: ['c', 'h'] },
  cpp: { name: 'C++', extensions: ['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx'] },
  php: { name: 'PHP', extensions: ['php'] },
  ruby: { name: 'Ruby', extensions: ['rb', 'rake', 'gemspec'] },
  swift: { name: 'Swift', extensions: ['swift'] },
  dart: { name: 'Dart', extensions: ['dart'] },
  lua: { name: 'Lua', extensions: ['lua'] },
  luau: { name: 'Luau', extensions: ['luau'] },
  elixir: { name: 'Elixir', extensions: ['ex', 'exs'] },
  bash: { name: 'Shell', extensions: ['sh', 'bash', 'zsh'] },
  scala: { name: 'Scala', extensions: ['scala'] },
  objc: { name: 'Objective-C', extensions: ['m', 'mm'] },
  zig: { name: 'Zig', extensions: ['zig'] },
  solidity: { name: 'Solidity', extensions: ['sol'] },
  r: { name: 'R', extensions: ['r', 'rscript'] },
  powershell: { name: 'PowerShell', extensions: ['ps1', 'psm1'] },
  css: { name: 'CSS', extensions: ['css'] },
} as const

export type SourceLanguage = keyof typeof languages

const byExtension = new Map<string, SourceLanguage>()
for (const language of Object.keys(languages) as SourceLanguage[]) {
  for (const extension of languages[language].extensions) byExtension.set(extension, language)
}

export function languageFor(path: string): SourceLanguage | undefined {
  if (['Rakefile', 'Gemfile'].includes(basename(path))) return 'ruby'
  const extension = extname(path).slice(1)
  if (extension === 'C' || extension === 'H') return 'cpp'
  return byExtension.get(extension.toLowerCase())
}
