import { posix } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compareBaseline, encodeBaseline } from '../src/baseline.js'
import { digest, fingerprint, normalize } from '../src/edits.js'
import { kinds, summarize, type Analysis } from '../src/engine.js'
import { analyzeInventory } from '../src/inventory/index.js'
import type { Project, Proposal } from '../src/model.js'

function scan(inputs: Record<string, string | Buffer>, proposals?: Proposal[]): Analysis {
  const project: Project = {
    root: '/checkout/private-project',
    warnings: [],
    files: Object.entries(inputs).map(([path, value]) => ({
      path,
      text: typeof value === 'string' ? value : null,
      hash: digest(value),
      bytes: Buffer.byteLength(value),
      ext: posix.extname(path),
      protected: false,
    })),
  }
  const findings = normalize(project, proposals ?? analyzeInventory(project))
  return {
    project,
    findings,
    summary: summarize(project, findings),
    fingerprint: fingerprint(project),
    elapsedMs: 99,
    cached: false,
    options: {},
  }
}

function code(count = 1, prefix = '', path = 'lib/private.js', body = 'secret', newline = '\n'): Analysis {
  const block = ['function internal() {', '  return "' + body + '"', '}'].join(newline)
  const text = prefix + (block + newline).repeat(count)
  const hits = [...text.matchAll(/function internal/g)].map((hit): Proposal => ({
    path,
    line: text.slice(0, hit.index).split('\n').length,
    name: 'internal',
    kind: 'code',
    risk: 'safe',
    rule: 'js.private',
    title: 'Private label',
    evidence: ['Private note'],
    edits: [{ path, start: hit.index, end: hit.index + block.length + newline.length, replacement: '' }],
  }))
  return scan({ [path]: text }, hits)
}

describe('portable CI baseline', () => {
  it('only writes deterministic, versioned digests, independent of presentation and checkout paths', () => {
    const a = code(2)
    const raw = encodeBaseline(a)
    expect(raw).not.toMatch(/checkout|private|secret|internal|function|\.js|Private note|Private label/)
    expect(JSON.parse(raw)).toMatchObject({
      format: 'shrink-anything/baseline',
      version: 1,
      scope: expect.stringMatching(/^[0-9a-f]{64}$/),
      entries: [expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/)],
    })
    a.project.root = '/CI/other-clone'
    a.summary.name = 'other-clone'
    a.findings.reverse()
    a.findings[0].id = 'a different run'
    a.findings[0].title = 'New display copy'
    a.findings[0].evidence = ['New evidence wording']
    expect(encodeBaseline(a)).toBe(raw)
    expect(compareBaseline(a, raw)).toEqual({ added: [], unchanged: 2, resolved: 0 })
  })

  it('matches moved exact edits across changed line numbers, UTF-16 offsets and CRLF', () => {
    const a = code()
    const after = code(1, 'const label = "🌟"\r\n\r\n', undefined, 'secret', '\r\n')
    expect(after.findings[0].id).not.toEqual(a.findings[0].id)
    expect(compareBaseline(after, encodeBaseline(a))).toEqual({ added: [], unchanged: 1, resolved: 0 })
  })

  it('survives a BOM before a declaration moving onto the preceding line', () => {
    const raw = encodeBaseline(code(1, '\uFEFF'))
    expect(compareBaseline(code(1, '\uFEFF// inserted header\n'), raw).unchanged).toBe(1)
  })

  it('has a stable ordering for different findings, even when the presentation changes', () => {
    const a = scan({
      'index.js': 'export {}',
      'photos/a.png': Buffer.from([1]),
      'photos/b.png': Buffer.from([2, 3]),
    })
    expect(a.findings).toHaveLength(2)
    const raw = encodeBaseline(a)
    a.findings.reverse()
    a.project.files.reverse()
    expect(encodeBaseline(a)).toBe(raw)
  })

  it('counts exceptions individually, preserving current order and the actual new finding objects', () => {
    const raw = encodeBaseline(code(2))
    const more = code(4)
    const result = compareBaseline(more, raw)
    expect(result).toEqual({ added: more.findings.slice(2), unchanged: 2, resolved: 0 })
    expect(result.added[0]).toBe(more.findings[2])
    expect(compareBaseline(code(1), raw)).toEqual({ added: [], unchanged: 1, resolved: 1 })
    expect(compareBaseline(code(0), raw)).toEqual({ added: [], unchanged: 0, resolved: 2 })
    expect(compareBaseline(more, encodeBaseline(code(0)))).toEqual({
      added: more.findings,
      unchanged: 0,
      resolved: 0,
    })
  })

  it('invalidates changes to code, same-basename path, rule, risk, name, kind and replacement', () => {
    const a = code()
    const raw = encodeBaseline(a)
    const variants = [code(1, '', 'else/private.js'), code(1, '', undefined, 'edited')]
    for (const patch of [
      { rule: 'js.other' },
      { risk: 'review' },
      { name: 'different' },
      { kind: 'simplify' },
      { edits: [{ ...a.findings[0].edits![0], replacement: ';' }] },
    ]) {
      const b = code()
      Object.assign(b.findings[0], patch)
      variants.push(b)
    }
    for (const b of variants) {
      expect(compareBaseline(b, raw)).toEqual({ added: b.findings, unchanged: 0, resolved: 1 })
    }
  })

  it('binds every edited range and related file in a finding without depending on array order', () => {
    const group = (name = 'b', body = 'one') =>
      scan(
        {
          'one.ts': 'call()\n',
          'two.ts': 'fn ' + body,
          'three.ts': 'call()\n',
        },
        [
          {
            path: 'one.ts',
            line: 1,
            rule: 'ts.group',
            risk: 'safe',
            kind: 'code',
            title: 'Group',
            evidence: [],
            related: [
              { path: 'two.ts', line: 1, name },
              { path: 'three.ts', line: 1 },
            ],
            edits: [
              { path: 'two.ts', start: 3, end: 6, replacement: '' },
              { path: 'one.ts', delete: true },
            ],
          },
        ],
      )
    const a = group()
    const raw = encodeBaseline(a)
    a.findings[0].related!.reverse()
    a.findings[0].edits!.reverse()
    expect(encodeBaseline(a)).toBe(raw)
    expect(compareBaseline(group('c'), raw).added).toHaveLength(1)
    expect(compareBaseline(group('b', 'two'), raw).added).toHaveLength(1)
  })

  it('detects changed review-only function bodies including related clones beyond the first line', () => {
    function review(prefix: string, value: string) {
      const body = 'function fn() {\n' + '  // detail\n'.repeat(30) + '  return ' + value + '\n}'
      return scan({ 'src/a.js': 'function fn() {}', 'src/b.js': prefix + body }, [
        {
          path: 'src/a.js',
          line: 1,
          name: 'fn',
          kind: 'duplicate',
          risk: 'review',
          rule: 'duplicate.structure',
          title: 'Review clones',
          evidence: [],
          related: [{ path: 'src/b.js', line: prefix.split('\n').length, name: 'fn' }],
        },
      ])
    }
    const raw = encodeBaseline(review('', '1'))
    expect(compareBaseline(review('// inserted\n\n', '1'), raw).unchanged).toBe(1)
    expect(compareBaseline(review('// inserted\n\n', '2'), raw).added).toHaveLength(1)
  })

  it('detects replacement of a binary with the same path and size', () => {
    const asset = (byte: number) =>
      scan({ 'index.js': 'export {}', 'assets/photo.png': Buffer.from([byte, 0, 3]) })
    const a = asset(4)
    const raw = encodeBaseline(a)
    expect(compareBaseline(a, raw).unchanged).toBe(1)
    expect(compareBaseline(asset(1), raw).resolved).toBe(1)
  })

  it('binds reviewed manifest entries to exact versions independently of other declarations', () => {
    const manifest = (dependencies: string) =>
      scan({
        'package.json': '{"dependencies":' + dependencies + '}',
        'index.js': 'export {}',
        'package-lock.json': '{}',
      })
    const raw = encodeBaseline(manifest('{"old":"1"}'))
    const next = manifest('{"added":"3", "old":\n"1"}')
    expect(compareBaseline(next, raw)).toMatchObject({
      added: [{ name: 'added' }],
      unchanged: 1,
      resolved: 0,
    })
    expect(compareBaseline(manifest('{"old":\n"2"}'), raw)).toMatchObject({ unchanged: 0, resolved: 1 })
  })

  it('rejects cached scans in both directions', () => {
    const a = code()
    const raw = encodeBaseline(a)
    a.cached = true
    expect(() => encodeBaseline(a)).toThrow(/fresh scan/)
    expect(() => compareBaseline(a, raw)).toThrow(/fresh scan/)
  })

  it('fails closed on missing source, invalid offsets or out-of-range locations', () => {
    const absent = code()
    absent.project.files.length = 0
    const invalid = code()
    invalid.findings[0].edits = [{ path: 'lib/private.js', start: 5, end: 4, replacement: '' }]
    const misplaced = code()
    misplaced.findings[0].line = 100
    for (const a of [absent, invalid, misplaced]) expect(() => encodeBaseline(a)).toThrow(/Cannot baseline/)
  })
})

describe('baseline schema and scope enforcement', () => {
  it('canonicalizes category sets while preserving exclude order and exact membership', () => {
    const a = code()
    const raw = encodeBaseline(a)
    a.options = { only: kinds.concat('code').reverse(), exclude: [] }
    expect(encodeBaseline(a)).toBe(raw)
    a.options.only = ['code']
    expect(() => compareBaseline(a, raw)).toThrow(/scope mismatch/i)
    a.options.exclude = ['src/**', '!src/app.ts']
    const scoped = encodeBaseline(a)
    a.options.exclude.reverse()
    expect(() => compareBaseline(a, scoped)).toThrow(/scope mismatch/i)
    a.options.exclude = []
    expect(() => compareBaseline(a, scoped)).toThrow(/scope mismatch/i)
  })

  it('binds ignore rules, but ignores the baseline file and unrelated changes to project files', () => {
    const original = scan({ '.gitignore': '*.log\n', 'pkg/.shrinkignore': 'dist\n' }, [])
    const raw = encodeBaseline(original)
    const later = scan(
      {
        'pkg/.shrinkignore': 'dist\r\n',
        '.gitignore': '*.log\r\n',
        '.shrink-baseline.json': raw,
        'custom/path.json': raw,
        'new.js': 'export {}',
      },
      [],
    )
    expect(encodeBaseline(later)).toBe(raw)
    expect(() => compareBaseline(scan({ '.gitignore': '*.log\n' }, []), raw)).toThrow(/scope mismatch/i)
    expect(() =>
      compareBaseline(scan({ '.gitignore': '*\n', 'pkg/.shrinkignore': 'dist\n' }, []), raw),
    ).toThrow(/scope mismatch/i)
  })

  it('rejects unknown keys, duplicate keys, invalid tokens, malformed JSON and unsupported versions', () => {
    const a = code()
    const raw = encodeBaseline(a)
    const parsed = JSON.parse(raw)
    for (const broken of [
      '',
      'null',
      '[]',
      '{}',
      'true',
      raw + 'another',
      raw.replace('{', '{"version": 1,'),
      ...[
        { format: 'another' },
        { version: 2 },
        { version: '1' },
        { scope: null },
        { scope: 'short' },
        { entries: null },
        { entries: [false] },
        { entries: ['A'.repeat(64)] },
        { entries: ['a'.repeat(63)] },
        { entries: {} },
        { extra: 'untrusted' },
        { entries: undefined },
      ].map((patch) => JSON.stringify({ ...parsed, ...patch })),
    ])
      expect(() => compareBaseline(a, broken)).toThrow(/baseline/i)
  })
})
