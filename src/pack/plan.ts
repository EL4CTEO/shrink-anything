import { posix } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import { compare } from '../edits.js'
import { appendRules, type parseManifest } from './manifest.js'
import type { Archive, PackFile } from './model.js'
import { readText, type Snapshot } from './snapshot.js'

// Collapse a reviewed subtree only when every shipped file beneath it is
// selected. Never generalize exclusions to arbitrary parent directories.
const reviewDir =
  /^(?:tests?|specs?|__tests__|e2e|bench(?:marks?|es)?|__benchmarks__|examples?|samples?|demos?|docs?|guides?)$/i

function siblingPattern(path: string) {
  const dir = posix.dirname(path)
  const suffix = /\.(?:test|spec|test-d|bench|benchmark)\.[cm]?[jt]sx?$/i.exec(path)?.[0]
  if (suffix) return posix.join(dir, '*' + suffix)
  if (reviewDir.test(posix.basename(dir)) && posix.extname(path)) return dir + '/*' + posix.extname(path)
}

export function exclusionRules(files: PackFile[]) {
  const dirs = new Map<string, { keep: boolean; count: number }>()
  function record(key: string, file: PackFile) {
    const stats = dirs.get(key) ?? { keep: false, count: 0 }
    stats.keep ||= file.action !== 'exclude'
    stats.count++
    dirs.set(key, stats)
  }
  function canFold(key: string) {
    const stats = dirs.get(key)
    return stats && !stats.keep && stats.count > 1
  }
  for (const file of files) {
    let dir = posix.dirname(file.path)
    const siblings = siblingPattern(file.path)
    if (siblings) {
      record(siblings, file)
      const all = posix.join(dir, '*' + posix.extname(file.path))
      if (siblings !== all) record(all, file)
    }
    while (dir !== '.') {
      if (reviewDir.test(posix.basename(dir)) || dir === '.github/workflows') record(dir, file)
      dir = posix.dirname(dir)
    }
  }
  const rules = new Set<string>()
  for (const file of files) {
    if (file.action !== 'exclude') continue
    const siblings = siblingPattern(file.path)
    let rule = siblings && canFold(siblings) ? siblings : file.path
    let dir = posix.dirname(file.path)
    while (dir !== '.') {
      if (canFold(dir)) rule = dir + '/**'
      dir = posix.dirname(dir)
    }
    rules.add(rule)
  }
  return [...rules].sort(compare)
}

export async function planPatch(
  snapshot: Snapshot,
  files: PackFile[],
  text: string,
  pkg: ReturnType<typeof parseManifest>,
) {
  const rules = exclusionRules(files)
  // npm matches patterns against paths. A long literal rule per file can
  // otherwise produce an enormous manifest and a quadratic second pack.
  if (rules.length > 4096 || rules.length * snapshot.files.size > 20_000_000) return
  const target = pkg.filesNode ? 'package.json' : '.npmignore'
  const exists = snapshot.files.has(target)
  let before = text
  let after: string
  let fallback = false
  if (pkg.filesNode) {
    after = appendRules(text, pkg.filesNode, rules)
  } else {
    before = exists ? await readText(snapshot.cwd, target) : ''
    let base = before
    if (!exists && snapshot.files.has('.gitignore')) {
      // Creating .npmignore switches off the root .gitignore fallback.
      // Preserve active rules but avoid publishing unrelated comments in a patch.
      const git = await readText(snapshot.cwd, '.gitignore')
      base = git
        .split(/(?<=\n)/)
        .filter((line) => !/^\s*(?:#|$)/.test(line))
        .join('')
      fallback = true
    }
    const eol = (base || text).includes('\r\n') ? '\r\n' : '\n'
    if (base && !base.endsWith('\n')) base += eol
    after = base + rules.map((rule) => '/' + rule + eol).join('')
  }
  const patch = createTwoFilesPatch(
    exists ? 'a/' + target : '/dev/null',
    'b/' + target,
    before,
    after,
    '',
    '',
    { context: 3, timeout: 1000 },
  )
  if (!patch) throw new Error('Could not generate the pack patch.')
  return { target, after, fallback, patch: patch.replace(/^=+\r?\n/, '') } as const
}

// Compare the complete second inventory, including modes. A pattern that
// selects one extra file (or adds a previously hidden one) invalidates the plan.
export function matchesPlan(after: Archive, files: PackFile[], manifestBytes: number | undefined) {
  const expected = files.filter((file) => file.action !== 'exclude')
  if (expected.length !== after.files.length) return false
  return expected.every((file, i) => {
    const actual = after.files[i]
    const bytes = file.path === 'package.json' ? (manifestBytes ?? file.bytes) : file.bytes
    return file.path === actual.path && file.mode === actual.mode && bytes === actual.bytes
  })
}
