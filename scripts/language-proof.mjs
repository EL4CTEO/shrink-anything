// One isolated source fixture per language. Exercise the public scan and edit paths.
// This measures named examples only. Reparse evidence is distinct from runtime tests.
import { mkdtempDisposableSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { strict as assert } from 'node:assert'
import { scan, select, changesFor, VERSION } from '../dist/index.js'
import { visitSyntax } from '../dist/languages/parser.js'
import { languages } from '../dist/languages/registry.js'

const samples = [
  ['JavaScript', 'math.js', 'old', 'function old(x) { return x * 2 }\nexport const live = 1\n'],
  ['TypeScript', 'math.ts', 'old', 'function old(x: number) { return x * 2 }\nexport const live = 1\n'],
  ['Python', 'maths.py', '_old', 'def _old(x):\n    return x * 2\n'],
  ['Go', 'maths.go', 'old', 'package maths\nfunc old(x int) int { return x * 2 }\n'],
  ['Rust', 'maths.rs', 'old', 'fn old(x: i32) -> i32 { x * 2 }\n'],
  [
    'Java',
    'Calc.java',
    'unused',
    'public final class Calc {\n  private static int unused(int x) { return x * 2; }\n  public int live() { return 1; }\n}\n',
  ],
  [
    'Kotlin',
    'Calc.kt',
    'unused',
    'class Calc {\n  private fun unused(x: Int): Int = x * 2\n  fun live() = 1\n}\n',
  ],
  [
    'Scala',
    'Calc.scala',
    'unused',
    'object Calc {\n  private def unused(x: Int): Int = x * 2\n  def live(): Int = 1\n}\n',
  ],
  [
    'C#',
    'Calc.cs',
    'Unused',
    'namespace Maths;\npublic sealed class Calc {\n  private static int Unused(int x) => x * 2;\n  public int Live() { return 1; }\n}\n',
  ],
  ['C', 'calc.c', 'old', 'static int old(int x) { return x * 2; }\nint live(void) { return 1; }\n'],
  ['C++', 'calc.cpp', 'old', 'static int old(int x) { return x * 2; }\nint live() { return 1; }\n'],
  ['Objective-C', 'calc.m', 'old', 'static int old(int x) { return x * 2; }\nint live(void) { return 1; }\n'],
  [
    'Zig',
    'numbers.zig',
    'twice',
    'fn twice(x: i32) i32 { const y = x + x; return y; }\npub fn live() void {}\n',
  ],
  [
    'PHP',
    'Invoice.php',
    'oldPhp',
    '<?php\nnamespace Shop;\nfinal class Invoice {\n  public function current() { return 7; }\n  private static function oldPhp(int $x): int { return $x * 2; }\n}\n',
  ],
  [
    'Ruby',
    'invoice.rb',
    'old_ruby',
    'class Invoice\n  def current; 7; end\n  private\n  def old_ruby(x)\n    x * 2\n  end\n  public\n  def another; 3; end\nend\n',
  ],
  [
    'Elixir',
    'invoice.ex',
    'old_elixir',
    'defmodule Shop.Invoice do\n  def current(), do: 7\n  defp old_elixir(x), do: x * 2\nend\n',
  ],
  [
    'Swift',
    'Values.swift',
    'obsolete',
    'let title = "🍎"\nprivate func obsolete(_ value: Int) -> Int { return value * 2 }\n',
  ],
  ['Dart', 'values.dart', '_twice', 'const icon = "🎯";\nint _twice(int value) => value * 2;\n'],
  [
    'Solidity',
    'math.sol',
    'twice',
    'pragma solidity ^0.8.20;\nlibrary Math {\n    function twice(uint n) private pure returns (uint) { return n * 2; }\n}\n',
  ],
  ['Lua', 'scores.lua', 'obsolete', 'local function obsolete(n) return n + 1 end\nreturn 1\n'],
  ['Luau', 'scores.luau', 'obsolete', 'local function obsolete(n) return n + 1 end\nreturn 1\n'],
  ['Shell', 'scores.sh', '_obsolete', '#!/usr/bin/env bash\n_obsolete() { echo 7; }\necho ok\n'],
  [
    'R',
    'scores.R',
    '.spare.value',
    '.spare.value <- function(x, scale = 2L) {\n  x * scale\n}\npublic <- function(x) x + 1\n',
  ],
  [
    'PowerShell',
    'tool.ps1',
    'Test-Old',
    'function private:Test-Old { param($value)\n return $value + 1 }\nWrite-Output ok\n',
  ],
  ['CSS', 'theme.css', '--_old-token', ':root {\n  --_old-token: #abcdef;\n  --theme: #333;\n}\n'],
]
assert.deepEqual(
  new Set(samples.map(([s]) => s)),
  new Set(['JavaScript', 'TypeScript', ...Object.values(languages).map((l) => l.name)]),
)
const cases = []
for (const [language, path, name, text] of samples) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'shrink-proof-'))
  try {
    const file = join(temp.path, path)
    writeFileSync(file, text)
    const options = { only: ['code'], deep: true }
    const result = await scan(temp.path, options)
    const item = select(result.findings).find((f) => f.name === name)
    if (!item) {
      console.error(
        language,
        name,
        result.findings.map((f) => [f.name, f.risk, f.evidence[1]]),
        result.project.warnings,
      )
      process.exitCode = 1
      continue
    }
    const [change] = changesFor(result.project, [item])
    const after = change.after.toString()
    assert(!after.includes(name), language)
    assert.equal(await visitSyntax(path, after, () => {}), true, language)
    assert.equal(readFileSync(file, 'utf8'), text)
    if (language === 'JavaScript' || language === 'TypeScript')
      writeFileSync(file, text + 'export const use = ' + name + '(3)\n')
    else writeFileSync(join(temp.path, 'links.json'), JSON.stringify([name]))
    const used = await scan(temp.path, options)
    assert(!select(used.findings).some((f) => f.name === name), language + ' retained reference')
    cases.push({
      language,
      path,
      name,
      rule: item.rule,
      bytes: item.bytes,
      reparsed: true,
      referencePreventedEdit: true,
      control: language.endsWith('Script') ? 'live export' : 'reference in links.json',
    })
  } finally {
    temp.remove()
  }
}
console.log(
  JSON.stringify(
    {
      version: VERSION,
      node: process.version,
      mode: 'deep',
      description:
        'Isolated positive and negative examples only. Bytes belong to synthetic source fixtures. No project build or runtime suite.',
      cases,
    },
    null,
    2,
  ),
)
