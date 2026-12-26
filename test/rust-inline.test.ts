import { describe, expect, it } from 'vitest'
import type { Project } from '../src/model.js'
import { analyzeLanguages } from '../src/languages/index.js'
import { analyzeReductions } from '../src/reduce/index.js'

function project(files: Record<string, string>): Project {
  return {
    root: '.',
    warnings: [],
    files: Object.entries(files).map(([path, text]) => ({
      path,
      text,
      bytes: Buffer.byteLength(text),
      hash: '',
      ext: '.rs',
      protected: false,
    })),
  }
}

const body = '(input: i32) -> i32 { let scale = input * 8; let result = scale + 15; result * 2 + scale }'
const pair = 'fn first' + body + '\nfn second' + body + '\n'

async function findings(text: string, deep = true) {
  const input = project({ 'src/lib.rs': text })
  const result = [
    ...(await analyzeLanguages(input, deep)),
    ...(await analyzeReductions(input, { similar: deep, concise: deep })),
  ]
  expect(input.warnings).toEqual([])
  return result
}

describe('inline Rust test code', () => {
  it('excludes crate-level test attributes before import, code and duplicate analysis', async () => {
    for (const header of [
      '#![cfg(test)]',
      '// notice\n#![cfg(test)]',
      '#![allow(dead_code)]\n#![cfg(test)]',
      '#![cfg(all(feature = "web", test))]',
    ]) {
      const source = header + '\n\nuse std::io::Read;\n' + pair
      expect(await findings(source), header).toEqual([])
      expect(await findings(source, false), header).toEqual([])
    }
  })

  it('keeps test references as evidence, including references in a test-only companion file', async () => {
    const input = project({
      'src/lib.rs':
        'fn needed() {}\nfn local() {}\n#[cfg(test)]\nmod helpers { fn run() { super::local(); } }\n',
      'src/checks.rs': '#![cfg(test)]\nfn exercise() { crate::needed(); }\n',
    })
    expect(await analyzeLanguages(input, true)).toEqual([])
    expect(input.warnings).toEqual([])
  })

  it('skips nested helpers, test macros and comments between stacked attributes', async () => {
    const source = [
      '#[cfg(test)]',
      '// keep the whole module',
      '#[allow(dead_code)]',
      'mod helpers { mod nested { ' + pair + ' } }',
      'mod support { #![cfg(test)] ' + pair + ' }',
      'mod tests { ' + pair + ' }',
      '#[tokio::test(start_paused = true)]',
      'async fn integration() { fn helper' + body + ' }',
      '#[crate::test]',
      'fn run' + body,
      '#[test_case(1)]',
      'fn parameterized' + body,
      '#[cfg(all(feature = "web", test))]',
      'fn guarded' + body,
    ].join('\n')
    expect(await findings(source)).toEqual([])
  })

  it('keeps production duplicates in mixed groups with and without similarity analysis', async () => {
    const source = '#[test]\nfn fixture' + body + '\n' + pair
    for (const deep of [false, true]) {
      const results = await findings(source, deep)
      const copies = results.filter((p) => p.kind === 'duplicate')
      expect(copies).toMatchObject([{ name: 'first', related: [{ name: 'second' }] }])
      expect(results.some((p) => p.name === 'fixture')).toBe(false)
    }
  })

  it('filters a test body before it can enter the near-duplicate index', async () => {
    const calculation = `(input: i32) -> i32 {
        let scale = input * 8;
        let base = scale + 15;
        let half = base / 2;
        let total = half + scale;
        let limit = base + 200;
        let excess = (total - limit).max(0);
        let adjusted = total - excess;
        adjusted * 3 + half
    }`
    const left = 'fn compute' + calculation + '\n'
    const right = 'fn check' + calculation.replace('* 3', '* 4') + '\n'
    const near = (text: string) =>
      findings(text).then((items) => items.filter((item) => item.rule === 'duplicate.near'))
    expect(await near(left + right)).toHaveLength(1)
    expect(await near(left + '#[cfg(test)]\n' + right)).toEqual([])
  })

  it('retains shared and negative predicates as production review targets', async () => {
    for (const attr of [
      '#[cfg(not(test))]',
      '#[cfg(any(feature = "multipart", test))]',
      '#[cfg_attr(test, allow(dead_code))]',
      '#[cfg(all(feature = "test", not(test)))]',
      '#[typed_path("/test?")]',
      '#[custom_attribute]',
    ]) {
      const results = await findings(attr + '\nfn retained' + body + '\nfn other' + body + '\n')
      expect(results, attr).toContainEqual(expect.objectContaining({ kind: 'duplicate', name: 'retained' }))
      expect(results, attr).toContainEqual(
        expect.objectContaining({ kind: 'code', name: 'retained', risk: 'review' }),
      )
    }
  })

  it('downgrades private declarations in attributed crates and preserves ordinary safe edits', async () => {
    for (const header of [
      '#![cfg(any(test, feature = "server"))]',
      '#![cfg_attr(test, allow(dead_code))]',
      '#![no_std]',
    ]) {
      const results = await findings(header + '\n\n' + pair)
      expect(results.some((p) => p.kind === 'duplicate')).toBe(true)
      expect(results.some((p) => p.edits?.length)).toBe(false)
    }
    expect(await findings('fn unused() {}\n')).toMatchObject([{ name: 'unused', risk: 'safe' }])
  })
})
