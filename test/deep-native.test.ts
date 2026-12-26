import { extname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { changesFor, digest, normalize, select } from '../src/edits.js'
import { nativeDynamic } from '../src/languages/deep/native.js'
import { analyzeLanguages, visitSyntax } from '../src/languages/index.js'
import type { Project } from '../src/model.js'

function project(sources: Record<string, string | null>, protectedPaths: string[] = []): Project {
  return {
    root: '.',
    warnings: [],
    files: Object.entries(sources).map(([path, text]) => ({
      path,
      text,
      bytes: Buffer.byteLength(text ?? ''),
      ext: extname(path).toLowerCase(),
      hash: digest(text ?? ''),
      protected: protectedPaths.includes(path),
    })),
  }
}

async function rewritten(snapshot: Project) {
  const findings = normalize(snapshot, await analyzeLanguages(snapshot, true))
  expect(snapshot.warnings).toEqual([])
  const changes = changesFor(snapshot, select(findings))
  const outputs: Record<string, string> = {}
  for (const { path, after } of changes) {
    const text = after!.toString()
    expect(await visitSyntax(path, text, (_, root) => expect(root.hasError).toBe(false))).toBe(true)
    outputs[path] = text
  }
  return { findings, outputs }
}

describe('opt-in private native functions', () => {
  it('requires deep mode and reparses the exact edits across C, C++, Objective-C and Zig', async () => {
    const prefix = '\uFEFF// 🔧\r\n\r\n'
    const kept = {
      'util.c': prefix + 'int shipped(void) { return 0; }\r\n',
      'math.cc': 'int main() { return 0; }\n',
      'badge.m': '@implementation Badge\n- (void)undo {}\n@end\n',
      'menu.mm': '@implementation Menu\n@end\n',
      'numbers.zig': 'pub fn live() void {}\n',
    }
    const inputs = project({
      'util.c':
        prefix +
        'static int old(int x) { int y = x + 1; return y; }\r\n' +
        kept['util.c'].slice(prefix.length),
      'math.cc': 'static bool flip(bool x) { return !x; }\n' + kept['math.cc'],
      'badge.m': 'static void retired(void) {}\n' + kept['badge.m'],
      'menu.mm': 'static int stale(void) { return 7; }\n' + kept['menu.mm'],
      'numbers.zig': 'fn twice(x: i32) i32 { const y = x + x; return y; }\n' + kept['numbers.zig'],
    })
    expect((await analyzeLanguages(inputs)).every((item) => item.risk === 'review' && !item.edits)).toBe(true)
    const { findings, outputs } = await rewritten(inputs)
    expect(outputs).toEqual(kept)
    const names = findings.filter((item) => item.risk === 'safe').map((item) => item.name)
    expect(names.sort()).toEqual(['flip', 'old', 'retired', 'stale', 'twice'])
  })

  it.each([
    [
      'private.c',
      'c',
      'static int leaf(int x) { return x; }',
      'static int root(void) { return leaf(2); }',
      'int main(void) { return 0; }',
    ],
    [
      'private.cpp',
      'cpp',
      'static int leaf(int x) { return x; }',
      'static int root() { return leaf(2); }',
      'int main() { return 0; }',
    ],
    [
      'private.m',
      'objc',
      'static int leaf(int x) { return x; }',
      'static int root(void) { return leaf(2); }',
      'int publicEntry(void) { return 0; }',
    ],
    [
      'private.zig',
      'zig',
      'fn leaf(x: i32) i32 { return x; }',
      'fn root() i32 { return leaf(2); }',
      'pub fn publicEntry() i32 { return 0; }',
    ],
  ])(
    'removes a closed group in %s only when no external caller reaches it',
    async (path, language, leaf, root, entry) => {
      const source = [leaf, root, entry, ''].join('\n')
      const { findings, outputs } = await rewritten(project({ [path]: source }))
      const safe = findings.filter((item) => item.risk === 'safe')
      expect(safe).toHaveLength(1)
      expect(safe[0]).toMatchObject({
        rule: language + '.unreachable-group',
        name: 'leaf',
        related: [{ name: 'root' }],
      })
      expect(safe[0].edits).toHaveLength(2)
      expect(outputs).toEqual({ [path]: entry + '\n' })
      const reached = project({ [path]: source.replace('return 0;', 'return root();') })
      expect((await rewritten(reached)).outputs).toEqual({})
    },
  )

  it.each([
    [
      'unsafe.c',
      [
        'int published(void) { return 1; }',
        'static inline int inlined(void) { return 1; }',
        'static void __attribute__((constructor)) special(void) {}',
        'static void tagged(void) __attribute__((used)) {}',
        'static void JNI_OnLoad(void) {}',
        'static char *pointer(void) { return 0; }',
        'static int many(int x, ...) { return x; }',
        'static void registered(void) { INSTALL(); }',
      ],
    ],
    [
      'conditional.c',
      [
        '#if EDIT',
        'static int cond(void) {return 1;}',
        '#endif',
        'static int local(void) {',
        '#define COUNT 1',
        'return 1;',
        '}',
      ],
    ],
    [
      'unsafe.cpp',
      [
        'namespace internal { static int nested() { return 3; } }',
        'struct S { static int member() {return 1;} };',
        '[[maybe_unused]] static int marked() { return 1; }',
        'static int computed(int x = 1) { return x; }',
        'static int extra() noexcept { return 1; }',
        'extern "C" int visible() { return 3; }',
      ],
    ],
    [
      'unsafe.m',
      [
        'static void load(void) {}',
        'static NSInteger custom(void) { return 0; }',
        '@implementation UI',
        '- (void)undo {}',
        '@end',
      ],
    ],
    [
      'unsafe.zig',
      [
        'pub fn visible() void {}',
        'export fn special() void {}',
        'fn custom() callconv(.C) void {}',
        'fn computed(comptime x: u32) u32 { return x; }',
        'fn throws() !void {}',
        'const Type = struct { fn member() void {} };',
        'fn panic() void {}',
        '/// Attached documentation',
        '',
        'fn documented() void {}',
      ],
    ],
    ['build.zig', ['fn buildHelper() void {}']],
    ['util.h', ['static int fromHeader(void) { return 1; }']],
    ['api.hpp', ['static int anotherHeader() { return 2; }']],
  ] as const)('leaves contracts, hooks and ambiguous definitions in %s for review', async (path, lines) => {
    const snapshot = project({ [path]: lines.join('\n') + '\n' })
    const result = await analyzeLanguages(snapshot, true)
    expect(snapshot.warnings).toEqual([])
    expect(result.length).toBeGreaterThan(0)
    expect(result.every((item) => item.risk === 'review' && !item.edits)).toBe(true)
  })

  it('keeps referenced callbacks, conflicting definitions and attached comments intact', async () => {
    const source = [
      'static int overloaded(int x) { return x; }',
      'static int overloaded() { return 1; }',
      'static int callback() { return 3; }',
      'int (*handler)() = &callback;',
      '// preserved',
      'static int annotated() { return 2; }',
      'static int elsewhere() { return 4; }',
    ].join('\n')
    const snapshot = project({ 'src/api.cpp': source, 'consumer.h': 'int elsewhere(void);\n' }, [
      'consumer.h',
    ])
    expect((await rewritten(snapshot)).outputs).toEqual({})
  })

  it('propagates token pasting and unreadable headers across the C family, leaving Zig independent', async () => {
    for (const header of ['#define COMBINE(a,b) a ## b\n', null]) {
      const inputs = project(
        {
          'build.h': header,
          'api.c': 'static int old(void) { return 3; }\n',
          'menu.mm': 'static void retired(void) {}\n',
          'src.cc': 'static bool hidden() { return true; }\n',
          'free.zig': 'fn orphan() void {}\n',
        },
        ['build.h'],
      )
      const results = await analyzeLanguages(inputs, true)
      expect(inputs.warnings).toEqual([])
      expect(results.filter((item) => item.risk === 'safe').map((item) => item.name)).toEqual(['orphan'])
      const manual = results.filter((item) => item.risk === 'review')
      expect(manual).toHaveLength(3)
      expect(manual.every((item) => !item.edits && /Dynamic|unreadable/.test(item.evidence.join(' ')))).toBe(
        true,
      )
    }
  })

  it('blocks Zig reflection in protected consumers', async () => {
    const inputs = project(
      {
        'library.zig': 'fn hidden() void {}\n',
        'entry.zig': 'pub fn resolve(name: []const u8) void { @field(@This(), name)(); }\n',
      },
      ['entry.zig'],
    )
    const results = await analyzeLanguages(inputs, true)
    expect(results).toMatchObject([{ risk: 'review', name: 'hidden' }])
    expect(results[0].evidence.join(' ')).toContain('Dynamic')
  })

  it('recognizes generated names, assembly, linkage tricks and line-sensitive builtins', () => {
    for (const text of [
      '#define static',
      '#define/**/ static extern',
      '#/**/define static',
      '#pragma weak symbol',
      '#include SOURCE',
      '#include "private.cpp"',
      '##',
      '%:%:',
      '??=',
      '\\\n',
      '__COUNTER__',
      '__LINE__',
      '__asm',
      '__asm__',
      'dlsym(handle, sym)',
      'GetProcAddress',
      'NSSelectorFromString',
    ]) {
      expect(nativeDynamic('cpp', text), text).toBe(true)
    }
    for (const text of [
      '@"dynamic"',
      '@field',
      '@hasDecl',
      '@typeInfo',
      '@export',
      '@extern',
      'asm',
      '@src()',
    ]) {
      expect(nativeDynamic('zig', text), text).toBe(true)
    }
    expect(nativeDynamic('c', '#pragma once\n#include <stddef.h>')).toBe(false)
    expect(nativeDynamic('zig', 'const std = @import("std");')).toBe(false)
  })
})
