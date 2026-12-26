import { extname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { analyzeLanguages, visitSyntax } from '../src/languages/index.js'
import { changesFor, digest, normalize, select } from '../src/edits.js'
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

async function rewrite(sources: Record<string, string>) {
  const snapshot = project(sources)
  const findings = normalize(snapshot, await analyzeLanguages(snapshot))
  expect(snapshot.warnings).toEqual([])
  const changes = changesFor(snapshot, select(findings))
  for (const { path, after } of changes) {
    expect(await visitSyntax(path, after!.toString(), () => {})).toBe(true)
  }
  return Object.fromEntries(changes.map((change) => [change.path, change.after!.toString()]))
}

describe('polyglot code edits', () => {
  it('uses UTF-16 offsets while preserving BOMs, astral characters, CRLF and adjacent declarations', async () => {
    const prefix = '\ufeff# coding: utf-8\r\nICON = "🐙"\r\n'
    const suffix = 'def kept():\r\n    return ICON\r\n'
    expect(
      await rewrite({
        'pkg.py': prefix + 'def _古い(a: int = 2) -> int:\r\n    return a * 2\r\n' + suffix,
        'tools.py': '\ufeffdef _first(): return 42\r\n' + suffix,
        'src/lib.rs': '\ufefffn stale() {}\npub fn shipped() {}\n',
        'cart.go': 'package main\r\nfunc main() {}\r\nfunc staleGo() {}',
      }),
    ).toEqual({
      'pkg.py': prefix + suffix,
      'tools.py': '\ufeff' + suffix,
      'src/lib.rs': '\ufeffpub fn shipped() {}\n',
      'cart.go': 'package main\r\nfunc main() {}\r\n',
    })
  })

  it('isolates private functions with only self-references and never parses fake definitions inside strings', async () => {
    const kept = 'DATA = """\ndef _ghost(): pass\n"""\n'
    expect(
      await rewrite({
        'utils.py': kept + 'def _rec(n):\n    return _rec(n-1) if n else 1\n',
        'tools.go': 'package tools\nfunc old(n int) int { return old(n) }\nfunc Exported() {}\n',
        'utils.rs': 'fn gone() { gone(); }\nfn main() {}\n',
      }),
    ).toEqual({
      'utils.py': kept,
      'tools.go': 'package tools\nfunc Exported() {}\n',
      'utils.rs': 'fn main() {}\n',
    })
  })

  it('uses callers from protected files, configs, templates, malformed files and normalized names', async () => {
    const snapshot = project(
      {
        'pkg.py':
          'def _foo(): pass\ndef _bar(): pass\ndef _baz(): pass\ndef _used(): pass\ndef _main(): pass\n',
        'test.py': 'from pkg import _foo as f\ndef _excluded(): f()\n',
        'conf.json': '{"action":"_bar"}',
        'page.html': '{{ _baz() }}',
        'broken.py': 'def invalid(:\n    _used()',
        'more.py': '_ｍain()',
      },
      ['test.py'],
    )
    const findings = await analyzeLanguages(snapshot)
    expect(findings.filter((f) => f.kind === 'code')).toEqual([])
    expect(snapshot.warnings.join(' ')).toContain('broken.py')
  })

  it('requires manual review when use is dynamic, documentation-only or hidden by unreadable sources', async () => {
    const snapshot = project({
      'pkg.py': 'def _selected(): pass\n',
      'loader.py': 'getattr(pkg, "_" + name)()\n',
      'code.rs': 'fn documented() {}\n',
      'README.md': 'Call documented to run it.',
      'app.go': 'package app\nfunc helper() {}\n',
      'large.go': null,
    })
    const code = (await analyzeLanguages(snapshot)).filter((f) => f.kind === 'code')
    expect(code.map((f) => f.name)).toEqual(['_selected', 'documented', 'helper'])
    expect(code.every((f) => f.risk === 'review' && !f.edits)).toBe(true)
    expect(code[0].evidence.join(' ')).toContain('Dynamic')
    expect(code[1].evidence.join(' ')).toContain('README.md')
    expect(code[2].evidence.join(' ')).toContain('unreadable')
  })

  it('protects registration, signature side effects, package exports and class members in Python', async () => {
    const source = [
      '@endpoint("/live")',
      'def _handler(): pass',
      'def _side(x=register()): pass',
      'def _attr(x: foo.Bar): pass',
      'def _formatted(x=f"{register()}"): pass',
      'def _annotated() -> run(): pass',
      'def public(): pass',
      'class Service:',
      '    def _method(self): pass',
      '    def __init__(self): pass',
      'def _outer():',
      '    def _inner(): pass',
      '    return 1',
      '_outer()',
    ].join('\n')
    const result = await analyzeLanguages(
      project({ 'service.py': source, 'pkg/__init__.py': 'def _start(): pass\n' }),
    )
    expect(result.map((f) => f.name)).toEqual(
      expect.arrayContaining([
        '_handler',
        '_side',
        '_attr',
        '_formatted',
        '_annotated',
        'public',
        '_method',
        '_start',
      ]),
    )
    expect(result.every((f) => f.risk === 'review' && !f.edits)).toBe(true)
    expect(result.some((f) => f.name === '__init__')).toBe(false)
  })

  it('ignores test hooks and guards Rust attributes and ABIs', async () => {
    const source = [
      'fn main() {}',
      '#[test]',
      'fn works() {}',
      '#[cfg(test)]',
      'mod tests { fn fixture() {} }',
      '#[no_mangle]',
      'fn foreign() {}',
      'extern "C" fn api() {}',
      'pub fn external() {}',
      'pub(crate) fn shared() {}',
      'impl Foo { fn method(&self) {} }',
      'fn old() {}',
    ].join('\n')
    const result = await analyzeLanguages(project({ 'lib.rs': source }))
    expect(result.filter((f) => f.risk === 'safe').map((f) => f.name)).toEqual(['old'])
    expect(result.filter((f) => f.risk === 'review').map((f) => f.name)).toEqual([
      'foreign',
      'api',
      'external',
      'shared',
      'method',
    ])
  })

  it('keeps Go runtime functions, hooks, methods, external declarations and possible last import uses', async () => {
    const source = [
      'package main',
      'import "fmt"',
      'func init() {}',
      'func main() {}',
      'func assembly()',
      'func TestSuite() {}',
      'func (x T) method() {}',
      'func Exported() {}',
      'func old() { fmt.Println("test") }',
      'func plain() {}',
    ].join('\n')
    const result = await analyzeLanguages(project({ 'tool.go': source }))
    expect(result.filter((f) => f.risk === 'safe').map((f) => f.name)).toEqual(['plain'])
    expect(result.filter((f) => f.risk === 'review').map((f) => f.name)).toEqual([
      'method',
      'Exported',
      'old',
    ])
  })

  it('protects Unicode Go exports, dot imports, Rust generators and explicit Python exports', async () => {
    const snapshot = project({
      'cart.go': 'package cart\nfunc Étape() {}\n',
      'other.go': 'package cart\nimport . "math"\nfunc private() float64 { return Pi }\n',
      'lib.rs': 'include!("generated.rs");\nfn generated_hook() {}\n',
      'public.py': '__all__ = ["_listed"]\ndef _listed(): pass\n',
    })
    const code = (await analyzeLanguages(snapshot)).filter((f) => f.kind === 'code')
    expect(snapshot.warnings).toEqual([])
    expect(code.map((f) => f.name)).toEqual(['Étape', 'private', 'generated_hook'])
    expect(code.every((f) => f.risk === 'review')).toBe(true)
  })

  it('does not strand comments or delete adjacent code', async () => {
    const snapshot = project({
      'tool.py': '# rationale\ndef _a(): pass\ndef _b(): pass # directive\n',
      'src.rs': '/// Notes\nfn foo() {}\nfn bar() {} fn baz() {}\n',
      'pkg.go': 'package pkg\nfunc quux() {\n // rationale\n}\n',
    })
    const result = await analyzeLanguages(snapshot)
    expect(result).toHaveLength(6)
    expect(result.every((f) => f.risk === 'review' && !f.edits)).toBe(true)
  })

  it('preserves encoding declarations, module docstrings, computed exports and Rust docs', async () => {
    const snapshot = project({
      'encoding.py': '# coding: latin-1\n\ndef _first(): pass\n',
      'new_cookie.py': 'def _second(): pass\n# coding: latin-1\n',
      'doc.py': 'def _third(): pass\n\n("not a docstring")\n',
      'api.py': '__all__ = ["_fo" + "urth"]\ndef _fourth(): pass\n',
      'lib.rs': '/// Safety notes\n\nfn fifth() {}\n',
    })
    const result = await analyzeLanguages(snapshot)
    expect(result.filter((f) => f.kind === 'code')).toHaveLength(5)
    expect(result.every((f) => f.risk === 'review' && !f.edits)).toBe(true)
  })
})

describe('other syntax adapters', () => {
  it('separates strict trees from optional recovery and releases parser resources on visitor errors', async () => {
    const fail = () => {
      throw new Error('unexpected visitor')
    }
    expect(await visitSyntax('README.md', 'none', fail)).toBe(false)
    await expect(visitSyntax('broken.py', 'def bad(:', fail)).rejects.toThrow('Incomplete syntax')
    let recovered = false
    await visitSyntax('broken.py', 'def bad(:', fail, (_, root) => {
      recovered = root.hasError
    })
    expect(recovered).toBe(true)
    await expect(visitSyntax('fine.py', 'pass', fail)).rejects.toThrow('unexpected visitor')
    expect(await visitSyntax('fine.py', 'pass', (_, root) => expect(root.hasError).toBe(false))).toBe(true)
  })

  it.each([
    ['Demo.java', 'class Demo { private int gone() { return 1; } }'],
    ['Demo.kt', 'private fun gone() = 1\n'],
    ['Demo.cs', 'public class Demo { private int gone() { return 1; } }'],
    ['demo.c', 'static int *gone(void) { return NULL; }'],
    ['demo.cc', 'int Demo::gone() { return 42; }'],
    ['demo.php', '<?php function gone() {}'],
    ['Rakefile', 'def gone\n 42\nend'],
    ['demo.swift', 'private func gone() { }\n'],
    ['demo.dart', 'int gone() { return 42; }'],
    ['demo.lua', 'local function gone() return 1 end'],
    ['demo.luau', 'local gone = function() return 1 end'],
    ['demo.ex', 'defmodule Demo do\n defp gone(), do: :ok\nend'],
    ['demo.sh', 'function gone() { echo hi; }\n'],
  ])('reports %s definitions for review with no automatic edit', async (path, text) => {
    const snapshot = project({ [path]: text })
    const result = await analyzeLanguages(snapshot)
    expect(snapshot.warnings).toEqual([])
    const item = result.find((f) => f.name === 'gone')
    expect(item?.risk).toBe('review')
    expect(item?.edits).toBeUndefined()
  })

  it('treats PHP call names case-insensitively and ignores invalid syntax', async () => {
    const snapshot = project({
      'demo.php': '<?php function CheckCart() {} checkcart();',
      'invalid.py': 'def _ghost(): pass\ndef x( :\n',
      'invalid.luau': 'local function typed(x: number): number return x end',
    })
    expect(await analyzeLanguages(snapshot)).toEqual([])
    expect(snapshot.warnings.join(' ')).toContain('invalid.py')
    expect(snapshot.warnings.join(' ')).toContain('invalid.luau')
  })

  it('handles shell tests and multiple Lua files in one process', async () => {
    const snapshot = project({
      'build.sh': 'if [[ "$BRANCH" == "prod" ]]; then\n exit 0;\nfi\nold() { echo hi; }',
      'a.lua': 'function Foo.bar:unused() end',
      'b.lua': 'local function legacy() return 1 end',
      'c.luau': 'M.stale = function() return 0 end',
    })
    const code = (await analyzeLanguages(snapshot)).filter((f) => f.kind === 'code')
    expect(snapshot.warnings).toEqual([])
    expect(code.map((f) => f.name)).toEqual(['old', 'unused', 'legacy', 'stale'])
  })

  it('only proposes module review when neither the stem nor declared names have external mentions', async () => {
    const snapshot = project({
      'main.py': 'import tools\nprint(shared())\n',
      'tools.py': 'def helper(): pass\n',
      'util.py': 'def shared(): pass\n',
      'orphan.py': 'def stale(): pass\n',
      'views.py': 'def render_page(): pass\n',
      'runner.py': 'if __name__ == "__main__":\n    print(42)\n',
    })
    const modules = (await analyzeLanguages(snapshot)).filter((f) => f.kind === 'file')
    expect(modules).toHaveLength(1)
    expect(modules[0]).toMatchObject({
      path: 'orphan.py',
      risk: 'review',
      rule: 'python.unreferenced-module',
    })
    expect(modules[0].edits).toBeUndefined()
  })
})
