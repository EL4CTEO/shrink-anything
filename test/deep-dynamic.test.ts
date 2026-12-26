import { extname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { changesFor, digest, normalize, select } from '../src/edits.js'
import { analyzeLanguages, visitSyntax } from '../src/languages/index.js'
import { dynamicLookup } from '../src/languages/deep/dynamic.js'
import type { Project } from '../src/model.js'

async function review(sources: Record<string, string>, deep = true) {
  const project: Project = {
    root: '.',
    warnings: [],
    files: Object.entries(sources).map(([path, text]) => ({
      path,
      text,
      bytes: Buffer.byteLength(text),
      hash: digest(text),
      ext: extname(path),
      protected: path.startsWith('tests/'),
    })),
  }
  const findings = normalize(project, await analyzeLanguages(project, deep))
  const edits = select(findings)
  const rewritten: Record<string, string> = {}
  for (const change of changesFor(project, edits)) {
    const text = change.after!.toString()
    expect(await visitSyntax(change.path, text, () => {})).toBe(true)
    rewritten[change.path] = text
  }
  return { findings, edits, rewritten, warnings: project.warnings }
}

const php =
  '<?php\nnamespace Shop;\nfinal class Invoice {\n  public function current() { return 7; }\n  private static function oldPhp(int $x): int { return $x * 2; }\n}\n'
const ruby =
  'class Invoice\n  def current; 7; end\n  private\n  def old_ruby(x)\n    x * 2\n  end\n  public\n  def another; 3; end\nend\n'
const elixir =
  'defmodule Shop.Invoice do\n  def current(), do: 7\n  defp old_elixir(x), do: x * 2\n  defp extra() do\n    8\n  end\nend\n'

describe('opt-in private declarations in PHP, Ruby and Elixir', () => {
  it('requires deep mode and reparses exact edits while preserving neighboring declarations and CRLF', async () => {
    const files = { 'Invoice.php': php, 'invoice.rb': ruby.replaceAll('\n', '\r\n'), 'invoice.ex': elixir }
    expect((await review(files, false)).edits).toEqual([])
    const { edits, warnings, rewritten } = await review(files)
    expect(warnings).toEqual([])
    expect(edits.map((f) => f.name).sort()).toEqual(['extra', 'oldPhp', 'old_elixir', 'old_ruby'])
    expect(rewritten).toEqual({
      'Invoice.php': php.replace('  private static function oldPhp(int $x): int { return $x * 2; }\n', ''),
      'invoice.rb': files['invoice.rb'].replace('  def old_ruby(x)\r\n    x * 2\r\n  end\r\n', ''),
      'invoice.ex': 'defmodule Shop.Invoice do\n  def current(), do: 7\nend\n',
    })
  })

  it.each([
    [
      'helpers.php',
      '<?php\nclass Helpers {\n  private function first() { return $this->SECOND(); }\n  private function second() { return $this->FIRST(); }\n}\n',
      '  public function kept() { return $this->FiRsT(); }\n',
    ],
    [
      'helpers.rb',
      'class Helpers\n  private\n  def first; second; end\n  def second; first; end\nend\n',
      '  def kept; first; end\n',
    ],
    [
      'helpers.ex',
      'defmodule Helpers do\n  defp first(), do: second()\n  defp second(), do: first()\nend\n',
      '  def kept(), do: first()\n',
    ],
  ])('removes private cycles together and keeps a reachable cycle in %s', async (path, text, live) => {
    const free = await review({ [path]: text })
    expect(free.warnings).toEqual([])
    expect(free.edits).toHaveLength(1)
    expect(free.edits[0].rule).toMatch(/unreachable-group$/)
    expect(free.edits[0].edits).toHaveLength(2)
    expect(free.rewritten[path]).not.toMatch(/first|second/i)
    const reachable = await review({
      [path]: text.replace('  private', live + '  private').replace('  defp first', live + '  defp first'),
    })
    expect(reachable.warnings).toEqual([])
    expect(reachable.edits).toEqual([])
  })

  it.each([
    ['Invoice.php', php, '<?php\n$reader = new ReflectionClass($type);\n'],
    ['invoice.rb', ruby, 'obj.public_send(name)\n'],
    ['invoice.ex', elixir, 'apply(module, name, args)\n'],
  ])('lets dynamic calls in protected files veto the entire language for %s', async (path, text, caller) => {
    const files = { [path]: text, ['tests/' + path]: caller }
    const { warnings, findings, edits } = await review(files)
    expect(warnings).toEqual([])
    expect(edits).toEqual([])
    expect(findings.some((f) => f.evidence.join(' ').includes('Dynamic lookup'))).toBe(true)
  })

  it('keeps PHP visibility boundaries, attributes, framework hooks, signatures and case-insensitive callers', async () => {
    const keep = [
      php.replace('private static', 'protected static'),
      php.replace('private static', 'public'),
      php.replace('private static', '#[Inject]\n  private'),
      php.replace('int $x', 'int $x = 0'),
      php.replace('class Invoice', 'class Invoice extends ParentInvoice'),
      php.replace('class Invoice', 'class Invoice implements Contract'),
      php.replace('final class Invoice', 'trait Invoice'),
      php.replace('public function current()', 'use Billing;\n  public function current()'),
      php.replace('oldPhp', '__construct'),
      php.replace('oldPhp', 'invoice'),
      php.replace('oldPhp', 'getTaxAttribute'),
      php.replace('return 7;', 'return self::OLDPHP(2);'),
      php.replace('return $x * 2;', 'return $this->{$method}();'),
      '<?php\nfunction helper() { return 1; }\n',
    ]
    for (const text of keep) expect((await review({ 'Invoice.php': text })).edits, text).toEqual([])
    expect(
      (await review({ 'Invoice.php': php, 'tests/calls.php': '<?php Invoice::OldPHP(1);' })).edits,
    ).toEqual([])
  })

  it('tracks Ruby visibility changes and refuses mixins, class bodies with callbacks, singleton methods and hooks', async () => {
    const keep = [
      ruby.replace('private', 'protected'),
      ruby.replace('private', 'public'),
      ruby.replace('private', 'private :current'),
      ruby.replace('private', 'private if hidden'),
      ruby.replace('class Invoice', 'class Invoice < Base'),
      ruby.replace('class Invoice', 'module Invoice'),
      ruby.replace('private', 'include Billing\n  private'),
      ruby.replace('private', 'private\n  before_save :notify'),
      ruby.replace('old_ruby', 'self.old_ruby'),
      ruby.replace('old_ruby', 'to_str'),
      ruby.replace('old_ruby', 'initialize_copy'),
      ruby.replace('old_ruby(x)', 'old_ruby(x = default)'),
      ruby.replace('  public', '  attr_reader :state\n  public'),
      'class Invoice\n  private def inline; 1; end\nend\n',
      'class Invoice\n  private\n  def short(x) = x\nend\n',
    ]
    for (const text of keep) expect((await review({ 'invoice.rb': text })).edits, text).toEqual([])
  })

  it('requires a single plain Elixir clause in a direct named module without registration or generated code', async () => {
    const keep = [
      'def old(x), do: x',
      'defp old(x) when is_integer(x), do: x',
      'defp old(0), do: 0\n  defp old(x), do: x',
      'defp old(x \\\\ 1), do: x',
      'defp old({x, y}), do: x + y',
      'defp old(x)',
      'defp old(x), do: Other.macro(x)',
      '@doc false\n  defp old(x), do: x',
      'use GenServer\n  defp old(x), do: x',
      'defmacro generated(), do: 1\n  defp old(x), do: x',
      'defmodule Nested do\n    defp old(x), do: x\n  end',
    ]
    for (const body of keep) {
      const text = 'defmodule Demo do\n  ' + body + '\nend\n'
      expect((await review({ 'demo.ex': text })).edits, text).toEqual([])
    }
    expect((await review({ 'demo.exs': elixir })).edits).toEqual([])
  })

  it('blocks dynamic invocation, generated names and implicit entry locations', async () => {
    for (const text of [
      'call_user_func($name)',
      '$this->$fn()',
      'Foo::{$f}()',
      'method_exists($obj, $fn)',
      'Closure::fromCallable($callback)',
      'array_map([$obj, $fn], $data)',
    ])
      expect(dynamicLookup('php', text), text).toBe(true)
    for (const text of [
      'define_method(name)',
      'obj.__send__(name)',
      'instance_eval(code)',
      'respond_to?(name)',
      'private_method_defined?(name)',
      'alias_method :a, :b',
    ])
      expect(dynamicLookup('ruby', text), text).toBe(true)
    for (const text of [
      'Code.eval_string(s)',
      'defdelegate work(), to: Other',
      'quote do',
      '@before_compile Hook',
      'unquote(expr)',
    ])
      expect(dynamicLookup('elixir', text), text).toBe(true)
    const guarded = await review({
      'controllers/invoice.rb': ruby,
      'plugins/invoice.ex': elixir,
      'routes/Invoice.php': php,
    })
    expect(guarded.edits).toEqual([])
  })
})
