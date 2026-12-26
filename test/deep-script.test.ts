import { extname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { changesFor, digest, normalize, select } from '../src/edits.js'
import { scriptDynamic } from '../src/languages/deep/script.js'
import { analyzeLanguages, visitSyntax } from '../src/languages/index.js'
import type { Project } from '../src/model.js'

function project(sources: Record<string, string>): Project {
  return {
    root: '.',
    warnings: [],
    files: Object.entries(sources).map(([path, text]) => ({
      path,
      text,
      bytes: Buffer.byteLength(text),
      ext: extname(path),
      hash: digest(text),
      protected: path.startsWith('tests/'),
    })),
  }
}

async function analyze(sources: Record<string, string>) {
  const snapshot = project(sources)
  const proposals = await analyzeLanguages(snapshot, true)
  expect(snapshot.warnings).toEqual([])
  const selected = select(normalize(snapshot, proposals))
  const changed: Record<string, string> = {}
  for (const { path, after } of changesFor(snapshot, selected)) {
    const text = after!.toString()
    expect(await visitSyntax(path, text, () => {})).toBe(true)
    changed[path] = text
  }
  return { selected, proposals, changed }
}

const bash = '#!/usr/bin/env bash\n'
const unused = '_obsolete() { printf "old"; }\n'
const run = 'main() { printf "%s" "$1"; }\nmain "$@"\n'
const local = 'local function obsolete(n) return n + 1 end\n'

describe('deep script eligibility', () => {
  it('keeps script functions review-only by default', async () => {
    const snapshot = project({ 'a.lua': local, 'build.sh': bash + unused + run })
    const findings = await analyzeLanguages(snapshot)
    expect(findings.map((f) => f.name).sort()).toEqual(['_obsolete', 'obsolete'])
    expect(findings.every((f) => f.risk === 'review' && !f.edits)).toBe(true)
  })

  it.each(['lua', 'luau'])(
    'removes chunk-local %s declarations, preserving Unicode and CRLF',
    async (ext) => {
      const prefix = 'local label = "🍎"\r\n'
      const active = 'local function active() return label end\r\nreturn active()\r\n'
      const path = 'cart.' + ext
      const result = await analyze({ [path]: prefix + local.replace('\n', '\r\n') + active })
      expect(result.changed).toEqual({ [path]: prefix + active })
      expect(result.selected[0]).toMatchObject({ name: 'obsolete', rule: ext + '.unreferenced-function' })
    },
  )

  it.each(['lua', 'luau'])('groups a private %s call chain and retains it when reachable', async (ext) => {
    const path = 'logic.' + ext
    const pair = local + 'local function _outer(n) return obsolete(n) end\n'
    const result = await analyze({ [path]: pair + 'return 42\n' })
    expect(result.changed).toEqual({ [path]: 'return 42\n' })
    expect(result.selected).toHaveLength(1)
    expect(result.selected[0].rule).toBe(ext + '.unreachable-group')
    expect(result.selected[0].edits).toHaveLength(2)
    expect((await analyze({ [path]: pair + 'return _outer\n' })).selected).toEqual([])
  })

  it.each([
    'function obsolete() end\n',
    'function M.obsolete() end\n',
    'function M:obsolete() end\n',
    'local obsolete = function() end\n',
    'do\nlocal function obsolete() end\nend\n',
    'local function __index() end\n',
    'local function onEvent() end\n',
    'local function _ENV() end\n',
    '-- attached\n' + local,
    'f()\n' + local + '-- keep these two calls separate\n(g)()\n',
  ])('does not cut non-local, hooked or ambiguous Lua forms %s', async (text) => {
    expect((await analyze({ 'cart.lua': text })).selected).toEqual([])
  })

  it('keeps protected references, documentation and dynamic lookups across Lua dialects', async () => {
    for (const [path, text] of [
      ['tests/use.luau', 'obsolete()'],
      ['tests/introspect.luau', 'local lookup = debug.getlocal'],
      ['tests/load.lua', 'local fn = loadstring("generated")'],
      ['notes.md', 'See obsolete for details.'],
    ])
      expect((await analyze({ 'cart.lua': local, [path]: text })).selected).toEqual([])
  })

  it.each([
    ['build.sh', '#!/bin/sh\n', unused, 'echo done\n'],
    ['build.bash', bash, 'function _obsolete { :; }\n', run],
    ['bin/deploy.sh', '#!/bin/bash\nset -euo pipefail\n', unused, run],
  ])('edits private helpers in standalone %s', async (path, header, fn, tail) => {
    const result = await analyze({ [path]: header + fn + tail })
    expect(result.changed).toEqual({ [path]: header + tail })
    expect(result.selected[0]).toMatchObject({ name: '_obsolete', rule: 'bash.unreferenced-function' })
  })

  it('removes a shell call chain together and preserves referenced groups', async () => {
    const pair = bash + unused + '_outer() { _obsolete; }\n'
    const result = await analyze({ 'build.sh': pair + run })
    expect(result.changed).toEqual({ 'build.sh': bash + run })
    expect(result.selected[0].rule).toBe('bash.unreachable-group')
    expect(result.selected[0].edits).toHaveLength(2)
    expect((await analyze({ 'build.sh': pair + '_outer\n' })).selected).toEqual([])
    expect((await analyze({ 'build.sh': pair + run, 'tests/use.sh': '_outer\n' })).selected).toEqual([])
  })

  it.each([
    ['no interpreter', unused + run],
    ['no entry command', bash + unused],
    ['setup alone', bash + unused + 'set -e\n'],
    ['public', bash + 'obsolete() { :; }\n' + run],
    ['hook', bash + '_cleanup() { :; }\n' + run],
    ['nested', bash + 'if true; then\n' + unused + 'fi\n' + run],
    ['redirect', bash + '_obsolete() { :; } >log\n' + run],
    ['subshell', bash + '_obsolete() ( echo 1 )\n' + run],
    ['non-POSIX syntax', '#!/bin/sh\nfunction _obsolete { :; }\n' + run],
    ['source', bash + unused + '. ./lib.sh\n' + run],
    ['export', bash + unused + 'export -f "$name"\n' + run],
    ['combined export flags', bash + unused + 'export -n -f "$name"\n' + run],
    ['dynamic export flags', bash + unused + 'export "$flags" "$name"\n' + run],
    ['quoted export flag', bash + unused + 'export "-f" "$name"\n' + run],
    ['reflection', bash + unused + 'declare -F\n' + run],
    ['status', bash + unused + 'echo "$?"\n'],
    ['trap', bash + unused + 'trap "$handler" EXIT\n' + run],
    ['computed name', bash + unused + '"$cmd" 1\n' + run],
    ['split command', bash + unused + '_ob"solete"\n' + run],
    ['escaped word', bash + unused + '_ob\\solete\n' + run],
  ])('leaves scripts with %s alone', async (_, text) => {
    expect((await analyze({ 'build.sh': text })).selected).toEqual([])
  })

  it('keeps completion scripts, unsupported interpreters and sourced helpers out of edits', async () => {
    const text = bash + unused + run
    for (const path of ['completions/build.sh', 'hooks/pre-commit.sh', 'tool.zsh'])
      expect((await analyze({ [path]: text })).selected).toEqual([])
    expect(
      (await analyze({ 'build.sh': text, 'tests/shared.bash': 'source ./build.sh\n' })).selected,
    ).toEqual([])
    expect(scriptDynamic('bash', 'compgen -A function')).toBe(true)
    expect(scriptDynamic('luau', 'local env = getfenv()')).toBe(true)
    expect(scriptDynamic('lua', 'local dump = string.dump')).toBe(true)
  })
})
