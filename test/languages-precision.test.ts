import { extname } from 'node:path'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { changesFor, digest, normalize, select } from '../src/edits.js'
import { analyzeLanguages, visitSyntax } from '../src/languages/index.js'
import type { Project } from '../src/model.js'

async function scan(sources: Record<string, string>, protectedPaths: string[] = []) {
  const project: Project = {
    root: '.',
    warnings: [],
    files: Object.entries(sources).map(([path, text]) => ({
      path,
      text,
      hash: digest(text),
      bytes: Buffer.byteLength(text),
      ext: extname(path).toLowerCase(),
      protected: protectedPaths.includes(path),
    })),
  }
  const findings = normalize(project, await analyzeLanguages(project))
  expect(project.warnings).toEqual([])
  return { project, findings, safe: select(findings) }
}

const cases = [
  {
    language: 'python',
    path: 'logic.py',
    prefix: '\ufeffICON = "🍎"\r\n',
    first: 'async def _odd(n): return await _even(n - 1) if n else False\r\n',
    second: 'async def _even(n): return await _odd(n - 1) if n else True\r\n',
    suffix: 'def public(): return 1\r\n',
    caller: 'def exported(): return _odd\n',
    names: ['_odd', '_even'],
    marker: '# registered\n',
    dynamic: 'resolve = ｇｌｏｂａｌｓ\n',
  },
  {
    language: 'go',
    path: 'logic.go',
    prefix: 'package logic\n',
    first: 'func odd(n int) bool { return n > 0 && even(n-1) }\n',
    second: 'func even(n int) bool { return n == 0 || odd(n-1) }\n',
    suffix: 'func Public() int { return 1 }\n',
    caller: 'var dispatch = odd\n',
    names: ['odd', 'even'],
    marker: '//go:noinline\n',
    dynamic: '//go:linkname symbol hidden\n',
  },
  {
    language: 'rust',
    path: 'logic.rs',
    prefix: 'const N: u32 = 1;\n',
    first: 'fn odd(n: u32) -> bool { n > 0 && even(n - 1) }\n',
    second: 'fn even(n: u32) -> bool { n == 0 || odd(n - 1) }\n',
    suffix: 'pub fn external() -> u32 { N }\n',
    caller: 'pub fn exported() -> bool { odd(N) }\n',
    names: ['odd', 'even'],
    marker: '#[inline]\n',
    dynamic: 'include!("generated.rs");\n',
  },
]

describe.each(cases)('$language private groups', (example) => {
  const { language, path, prefix, first, second, suffix, caller, names, marker, dynamic } = example
  const source = prefix + first + second + suffix

  it('proposes one atomic edit group for mutual recursion, preserving every surrounding byte', async () => {
    const { project, safe } = await scan({ [path]: source })
    expect(safe).toHaveLength(1)
    expect(safe[0]).toMatchObject({
      kind: 'code',
      rule: language + '.unreachable-group',
      path,
      name: names[0],
      line: 2,
      related: [{ path, name: names[1], line: 3 }],
      bytes: Buffer.byteLength(first + second),
    })
    expect(safe[0].edits).toHaveLength(2)
    const [change] = changesFor(project, safe)
    expect(change.after).toEqual(Buffer.from(prefix + suffix))
    expect(await visitSyntax(path, change.after!.toString(), () => {})).toBe(true)
  })

  it('preserves the full cycle when public code takes a function value or calls one member', async () => {
    expect((await scan({ [path]: source + caller })).safe).toEqual([])
  })

  it('keeps test, generated and excluded files as consumers without proposing them as targets', async () => {
    for (const dir of ['tests', 'generated', 'excluded']) {
      const retained = dir + '/consumer' + extname(path)
      const input = { [path]: source, [retained]: prefix + caller }
      const result = await scan(input, [retained])
      expect(result.safe).toEqual([])
      expect(result.findings.some((f) => f.path === retained)).toBe(false)
    }
  })

  it('respects attached directives, dynamic lookup and documentation-only mentions', async () => {
    expect((await scan({ [path]: prefix + marker + first + second + suffix })).safe).toEqual([])
    expect((await scan({ [path]: source + dynamic })).safe).toEqual([])
    expect((await scan({ [path]: source, 'README.md': 'See ' + names[0] })).safe).toEqual([])
  })

  it('keeps references between disjoint declarations even when the first and last mentions are internal', async () => {
    expect((await scan({ [path]: prefix + first + caller + second + suffix })).safe).toEqual([])
  })
})

describe('adversarial reference boundaries', () => {
  it('keeps exactly the reachable functions across generated Python reference graphs', async () => {
    // Generate function values rather than direct calls. For eight vertices,
    // each byte describes the outgoing references of one definition.
    const graph = fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 8, maxLength: 8 })
    const vertices = Array.from({ length: 8 }, (_, i) => i)
    const targets = (mask: number) => vertices.filter((i) => (mask & (1 << i)) !== 0)
    const refs = (mask: number) =>
      '[' +
      targets(mask)
        .map((i) => '_fn' + i)
        .join(', ') +
      ']'
    await fc.assert(
      fc.asyncProperty(graph, fc.integer({ min: 0, max: 255 }), async (edges, rootMask) => {
        // Compute transitive closure independently of the analyzer's grouping algorithm.
        let live = rootMask
        for (const _ of vertices) for (const i of targets(live)) live |= edges[i]
        const source =
          edges.map((mask, i) => 'def _fn' + i + '(): return ' + refs(mask)).join('\n') +
          '\nregistry = ' +
          refs(rootMask) +
          '\n'
        const { project, safe } = await scan({ 'graph.py': source })
        const removed = safe.flatMap((f) => [f, ...(f.related ?? [])].map((item) => item.name))
        expect(removed.sort()).toEqual(targets(~live).map((i) => '_fn' + i))
        // Applying any one proposal must never leave a reference to a removed name.
        for (const finding of safe) {
          const remaining = changesFor(project, [finding])[0].after!.toString()
          for (const item of [finding, ...(finding.related ?? [])]) expect(remaining).not.toContain(item.name)
        }
      }),
      { seed: 20261226, numRuns: 48 },
    )
  })

  it.each(['mod.__getattribute__(key)', 'operator.attrgetter(key)(mod)', 'fn.__globals__[key]'])(
    'does not edit a hidden Python target accessed via %s',
    async (expression) => {
      const { safe } = await scan({ 'mod.py': 'def _private(): return 42\n', 'consumer.py': expression })
      expect(safe).toEqual([])
    },
  )

  it('separates live dependencies and unrelated candidates from one-way private chains', async () => {
    const chain = 'def _entry(): return _middle()\ndef _middle(): return _value()\n'
    const retained = 'def _value(): return 1\ndef api(): return _value()\n'
    const extra = 'def _extra(): return 3\n'
    const { project, safe } = await scan({ 'library.py': chain + retained + extra })
    expect(safe.map((f) => f.name).sort()).toEqual(['_entry', '_extra'])
    const group = safe.find((f) => f.name === '_entry')!
    expect(group.related?.map((r) => r.name)).toEqual(['_middle'])
    expect(changesFor(project, [group])[0].after?.toString()).toBe(retained + extra)
    expect(changesFor(project, safe)[0].after?.toString()).toBe(retained)
  })

  it('treats ambiguous normalized spellings and callback strings as retained references', async () => {
    expect(
      (
        await scan({
          'duplicate.py': 'def _foo(): return _bar()\ndef _ｆoo(): return 1\ndef _bar(): return _foo()\n',
          'other.py': 'def _red(): return _blue()\ndef _blue(): return _red()\nhandler = "_red"\n',
        })
      ).safe,
    ).toEqual([])
  })

  it('does not follow a private group through a decorated async fixture, public default or annotation', async () => {
    const source = [
      '@pytest_asyncio.fixture',
      'async def _transport(): return await _open()',
      'async def _open(): return await _connect()',
      'async def _connect(): return 1',
      'def _setup(): return 2',
      'def start(arg=_setup()): return arg',
      'def _contract(): return int',
      'def public(value: _contract()): pass',
      '',
    ].join('\n')
    const { findings, safe } = await scan({ 'library.py': source })
    expect(safe).toEqual([])
    expect(findings.find((f) => f.name === '_transport')?.evidence.join(' ')).toContain('Decorators')
  })

  it('preserves private functions referenced by Go assembler or a protected Python type stub', async () => {
    const result = await scan({
      'bridge.go': 'package bridge\nfunc hidden() {}\n',
      'bridge.s': 'CALL bridge·hidden(SB)\n',
      'lib.py': 'def _signature(): pass\n',
      'lib.pyi': 'def _signature() -> None: ...\n',
    })
    expect(result.safe).toEqual([])
  })

  it('guards nested Rust implementations, registration macros, attributes, and separated documentation', async () => {
    const source = [
      'fn install() { impl MyTrait for Existing { fn exercise(&self) {} } }',
      'fn register() { inventory::submit!{Installer::new()} }',
      'fn store() { #[used] static VAL: u32 = 42; }',
      '/// State assumptions',
      '// and keep these notes',
      '',
      'fn documented() {}',
      '',
    ].join('\n')
    const { findings, safe } = await scan({ 'src/lib.rs': source })
    expect(safe).toEqual([])
    expect(findings.map((f) => f.name)).toEqual(
      expect.arrayContaining(['install', 'register', 'store', 'documented']),
    )
  })
})

describe('runtime and framework conventions', () => {
  it.each([
    ['Demo.java', 'class Demo { public static void main(String[] args) {} public void run() {} }'],
    ['Demo.kt', 'fun main() {}\nfun run() {}\n'],
    ['Demo.cs', 'class Demo { void Awake() {} void Update() {} void OnEnable() {} }'],
    ['app.php', '<?php class Demo { function __construct() {} function boot() {} }'],
    ['app.rb', 'class Demo\n def initialize\n end\n def perform\n end\nend'],
    ['demo.swift', 'func application() {}\nfunc scene() {}\n'],
    ['app.dart', 'void main() {}\nvoid initState() {}\n'],
    ['app.lua', 'local function Init() end\nfunction Start() end\n'],
    ['app.luau', 'function KnitInit() end\nfunction KnitStart() end\n'],
    ['demo.ex', 'defmodule Demo do\n def handle_info(x), do: x\nend'],
    ['build.sh', "cleanup() { :; }\nusage() { :; }\nmain() { :; }\nfinish() { :; }\ntrap 'finish' EXIT\n"],
  ])('does not flag recognized hooks in %s', async (path, text) => {
    const { findings } = await scan({ [path]: text })
    expect(findings.filter((f) => f.name !== 'Demo')).toEqual([])
  })
})
