import { describe, expect, it } from 'vitest'
import type { Project } from '../src/model.js'
import { changesFor, normalize, select } from '../src/edits.js'
import { analyzeReductions } from '../src/reduce/index.js'

async function reduce(text: string, options: { path?: string; protected?: boolean; concise?: boolean } = {}) {
  const project: Project = {
    root: '.',
    warnings: [],
    files: [
      {
        path: options.path ?? 'sample.go',
        ext: '.go',
        text,
        bytes: Buffer.byteLength(text),
        hash: '',
        protected: !!options.protected,
      },
    ],
  }
  const proposals = await analyzeReductions(project, { concise: options.concise ?? true })
  const findings = select(
    normalize(
      project,
      proposals.filter((p) => p.rule.startsWith('simplify.go-')),
    ),
  )
  const result = changesFor(project, findings)[0]?.after?.toString('utf8') ?? text
  expect(findings.reduce((bytes, f) => bytes + f.bytes, 0)).toEqual(
    Buffer.byteLength(text) - Buffer.byteLength(result),
  )
  return { findings, result }
}

const signature = 'func set(left string, right string) {}'
const pair = 'type Pair struct {\n\tKey   string\n\tValue string\n}'
const sample = 'package sample\n\n' + signature + '\n' + pair + '\n'

describe('Go grouping reductions', () => {
  it('only edits explicit deep analysis of unprotected complete source', async () => {
    for (const options of [{ concise: false }, { protected: true }, { path: 'sample_test.go' }])
      expect((await reduce(sample, options)).findings).toEqual([])
    expect((await reduce(sample + 'func broken( {')).findings).toEqual([])
  })

  it('uses the same type syntax and preserves order for arguments and named results', async () => {
    const source =
      'package sample\n\nfunc (r Reader) Read(x int, y int, z int, a []byte, b []byte, rest ...byte) (start int, end int) { return }\n'
    const { result, findings } = await reduce(source)
    expect(result).toBe(
      'package sample\n\nfunc (r Reader) Read(x, y, z int, a, b []byte, rest ...byte) (start, end int) { return }\n',
    )
    expect(findings).toHaveLength(3)
    expect(findings.every((f) => f.rule === 'simplify.go-parameters' && f.line === 3)).toBe(true)
    expect((await reduce(result)).findings).toEqual([])
  })

  it('handles interfaces, function types, callbacks, pointer types and previously grouped names', async () => {
    const source = [
      'package sample',
      'type Matcher interface { Same(a *p.Item, b *p.Item) bool }',
      'type Draw func(x, y int, z int)',
      'var eq = func(a string, b string) bool { return a == b }',
    ].join('\n')
    const { result, findings } = await reduce(source)
    expect(findings).toHaveLength(3)
    expect(result).toContain('Same(a, b *p.Item) bool')
    expect(result).toContain('func(x, y, z int)')
    expect(result).toContain('func(a, b string) bool')
  })

  it('never infers equivalence, merges across lines or changes variadic or unnamed parameters', async () => {
    const source = [
      'package sample',
      'type Byte = uint8',
      'type A func(byte, byte)',
      'type B func(x Byte, y byte, z ...byte)',
      'type C func(a string,\n b string)',
      'type D func(a int, b bool, c int)',
      'type E func(a int, b int, c int, d int, e int)',
      'type F func(_ int, b int)',
      'type G func(a int, /* separate */ b int)',
      'type H func(a func(int), b func(int))',
      'type I func(a int, b int) //nolint:revive',
    ].join('\n')
    expect((await reduce(source)).findings).toEqual([])
  })

  it('regroups a complete plain struct as one aligned change, including CRLF and non-ASCII context', async () => {
    const source = [
      '//go:build windows',
      '',
      'package sample',
      '// 🧭 Position',
      'type Position struct {',
      '\tLeft   int',
      '\tRight  int',
      '\tActive bool',
      '}',
      '',
    ].join('\r\n')
    const { result, findings } = await reduce(source)
    expect(findings).toMatchObject([{ rule: 'simplify.go-fields', line: 6, name: 'Position' }])
    expect(result).toBe(
      source.replace(
        '\tLeft   int\r\n\tRight  int\r\n\tActive bool',
        '\tLeft, Right int\r\n\tActive      bool',
      ),
    )
    expect((await reduce(result)).findings).toEqual([])
  })

  it('preserves build tags and declaration comments outside the edited list', async () => {
    const source = '// +build !js\n\npackage p\n\n// Pair holds a key and value.\n' + pair + '\n'
    expect((await reduce(source)).result).toBe(
      source.replace(pair, 'type Pair struct {\n\tKey, Value string\n}'),
    )
  })

  it('rejects structs with tags, embedded fields, comments, separators, blank names or long runs', async () => {
    for (const fields of [
      ['Key string', 'Value string `json:"v"`'],
      ['Key string', 'secret string'],
      ['Key string', 'Value string', 'Metadata'],
      ['Key string', 'Value string // optional'],
      ['// Key is public.', 'Key string', 'Value string'],
      ['Key string', '', 'Value string'],
      ['_ int', 'Pad int'],
      ['A int', 'B int', 'C int', 'D int'],
      ['Left string', 'Right string', 'Child struct{}'],
      ['Left string; Right string'],
    ]) {
      const source = 'package p\ntype T struct {\n\t' + fields.join('\n\t') + '\n}\n'
      expect((await reduce(source)).findings, fields.join(',')).toEqual([])
    }
  })

  it('skips alignment changes that would erase the gain', async () => {
    const source =
      'package p\ntype S struct {\n\tFirstLongName int\n\tSecondLongOne int\n\tOk bool\n\tName string\n}\n'
    expect((await reduce(source)).findings).toEqual([])
  })

  it('leaves explicit retention, source directives and C interoperability alone', async () => {
    for (const header of [
      '// shrink-ignore',
      '// @keep',
      '// Code generated by tool. DO NOT EDIT.',
      '//go:generate stringer -type=X',
      '//line source.go:1',
      '/*line source.go:1*/',
      '//export set',
      'import "C"',
      'import ("C")',
    ]) {
      const source = sample.replace('package sample', 'package sample\n' + header)
      expect((await reduce(source)).findings, header).toEqual([])
    }
  })
})
