import { extname } from 'node:path'
import { expect, test } from 'vitest'
import { changesFor, digest, normalize, select } from '../src/edits.js'
import { analyzeLanguages, visitSyntax } from '../src/languages/index.js'
import { jvmDynamic } from '../src/languages/deep/jvm.js'
import type { Project } from '../src/model.js'

function project(sources: Record<string, string>): Project {
  return {
    root: '.',
    warnings: [],
    files: Object.entries(sources).map(([path, text]) => ({
      path,
      text,
      hash: digest(text),
      bytes: Buffer.byteLength(text),
      ext: extname(path),
      protected: path.startsWith('tests/'),
    })),
  }
}

async function analyze(sources: Record<string, string>) {
  const tree = project(sources)
  const findings = normalize(tree, await analyzeLanguages(tree, true))
  expect(tree.warnings).toEqual([])
  const eligible = select(findings)
  const changes = changesFor(tree, eligible)
  for (const change of changes) {
    expect(await visitSyntax(change.path, change.after!.toString(), () => {})).toBe(true)
  }
  return {
    findings,
    eligible,
    rewritten: Object.fromEntries(changes.map((c) => [c.path, c.after!.toString()])),
  }
}

const samples = [
  [
    'Calc.java',
    'public final class Calc {',
    '  private static int unused(int x) { return x * 2; }',
    '  public int live() { return 1; }',
  ],
  ['Calc.kt', 'class Calc {', '  private fun unused(x: Int): Int = x * 2', '  fun live() = 1'],
  [
    'Calc.cs',
    'namespace Maths;\npublic sealed class Calc {',
    '  private static int Unused(int x) => x * 2;',
    '  public int Live() { return 1; }',
  ],
  ['Calc.scala', 'object Calc {', '  private def unused(x: Int): Int = x * 2', '  def live(): Int = 1'],
]
test.each(samples)(
  'opts in to explicit private methods and preserves neighboring lines in %s',
  async (path, header, target, kept) => {
    const source = [header, target, kept, '}', ''].join('\r\n')
    const basic = await analyzeLanguages(project({ [path]: source }))
    expect(basic.some((f) => f.risk === 'safe')).toBe(false)
    const { eligible, rewritten } = await analyze({ [path]: source })
    expect(eligible).toHaveLength(1)
    expect(eligible[0].name).toMatch(/^unused$/i)
    expect(rewritten[path]).toBe(source.replace(target + '\r\n', ''))
  },
)

test('allows plain file-private Kotlin functions and excludes Kotlin scripts', async () => {
  const { eligible, rewritten } = await analyze({
    'Library.kt': 'package utils\nprivate fun forgotten() { println(12) }\nfun api() = 9\n',
    'Build.kts': 'private fun scriptEntry() = 10\n',
  })
  expect(eligible.map((f) => f.name)).toEqual(['forgotten'])
  expect(rewritten['Library.kt']).toBe('package utils\nfun api() = 9\n')
})

test('preserves file annotations, compiler conventions and generated owners', async () => {
  const { eligible, findings } = await analyze({
    'Generated.Designer.cs':
      'class Designer {\n private void SetLabelsManually() {}\n private void PaintCanvas() {}\n}\n',
    'Tagged.kt': '@file:Suppress("unused")\npackage demo\nprivate fun tagged() = 0\n',
    'Case.scala': [
      'case class Row(id: Int) {',
      ' private def keyOf(): Int = id',
      '}',
      'object Container {',
      ' private def context()(implicit x: String): Int = 0',
      '}',
    ].join('\n'),
    'Interface.cs': 'class Sink {\n private void AppendFormatted(int number) {}\n}\n',
  })
  expect(findings.map((f) => f.name)).toEqual(
    expect.arrayContaining(['PaintCanvas', 'tagged', 'keyOf', 'context', 'AppendFormatted']),
  )
  expect(eligible).toEqual([])
})

test.each([
  [
    'Chain.java',
    'class Chain {',
    ' private int alpha() { return beta(); }',
    ' private int beta() { return 2; }',
    ' int open() { return alpha(); }',
  ],
  [
    'Chain.kt',
    'object Chain {',
    ' private fun alpha() = beta()',
    ' private fun beta() = 2',
    ' fun open() = alpha()',
  ],
  [
    'Chain.cs',
    'namespace Lib {\nclass Chain {',
    ' private int alpha() => beta();',
    ' private int beta() { return 2; }',
    ' public int Open() => alpha();',
  ],
  [
    'Chain.scala',
    'final class Chain {',
    ' private def alpha(): Int = beta()',
    ' private def beta(): Int = 2',
    ' def open(): Int = alpha()',
  ],
])(
  'groups private dependencies in %s and keeps them when reached by another member',
  async (path, header, first, last, caller) => {
    const close = path.endsWith('.cs') ? '}\n}' : '}'
    const text = [header, first, last, close, ''].join('\n')
    const result = await analyze({ [path]: text })
    expect(result.eligible).toMatchObject([
      { rule: expect.stringMatching(/unreachable-group$/), edits: [{}, {}] },
    ])
    expect(result.rewritten[path]).toBe([header, close, ''].join('\n'))
    const used = await analyze({ [path]: [header, first, last, caller, close, ''].join('\n') })
    expect(used.eligible).toEqual([])
  },
)

test.each([
  [
    'Guard.java',
    [
      'class Guard {',
      '  @Keep private void annotated() {}',
      '  private void marked(@Named String argument) {}',
      '  private void readObjectNoData() {}',
      '  private Object writeReplace() { return null; }',
      '  private synchronized void monitor() {}',
      '  private native int linked();',
      '  protected void visible() {}',
      '  class Nested {',
      '    private void nest() {}',
      '  }',
      '}',
      'interface Mode {',
      '  private void contract() {}',
      '}',
      '@Registered class Owner {',
      '  private void hidden() {}',
      '}',
      'class Child extends Parent {',
      '  private void inherited() {}',
      '}',
    ],
  ],
  [
    'Guard.kt',
    [
      'class Guard {',
      '  @Keep private fun annotated() {}',
      '  private fun String.extension() = length',
      '  private operator fun plus(x: Int) = x',
      '  private inline fun inlined() = 7',
      '  private suspend fun waiting() = 9',
      '  internal fun shared() {}',
      '  companion object {',
      '    private fun nested() = 2',
      '  }',
      '}',
      'interface Mode {',
      ' private fun contract() = 1',
      '}',
      'class Child: Parent() {',
      ' private fun inherited() = 1',
      '}',
    ],
  ],
  [
    'Guard.cs',
    [
      'class Guard {',
      ' [Keep] private void Annotated() {}',
      ' private void Parameter([Marker] string input) {}',
      ' private protected void Visible() {}',
      ' private void Deconstruct() {}',
      ' private void Add(int x) {}',
      ' private void OnStart() {}',
      ' private void Awake() {}',
      ' public void Shared() {}',
      '}',
      'static class Extensions {',
      ' private static int Hidden(this string s) => 3;',
      '}',
      '[Service] class Registered {',
      ' private int PrivatePart() => 3;',
      '}',
      'partial class Generated {',
      ' private int PartialMember() => 2;',
      '}',
      'class Child : Parent {',
      ' private int Inherited() => 3;',
      '}',
    ],
  ],
  [
    'Guard.scala',
    [
      'object Guard {',
      ' @Keep private def marked(): Int = 3',
      ' private implicit def conversion(x: Int): String = ""',
      ' private def apply(x: Int) = 2',
      ' private def unapply(x: String) = 4',
      ' private def map(x: Int) = 3',
      ' protected def shared(): Int = 2',
      '}',
      'trait Contract {',
      ' private def member(): Int = 3',
      '}',
      'class Child extends Parent {',
      ' private def hidden(): Int = 1',
      '}',
    ],
  ],
] as [string, string[]][])(
  'keeps annotated, implicit and externally visible contracts for review in %s',
  async (path, lines) => {
    const { eligible, findings } = await analyze({ [path]: lines.join('\n') + '\n' })
    expect(findings.length).toBeGreaterThan(1)
    expect(eligible.map((f) => f.name)).toEqual([])
  },
)

test('protected reflection consumers block the whole JVM family, and CLR consumers block C#', async () => {
  const sources = {
    'Calc.java': 'class Calc {\n private int unusedJava() { return 1; }\n}',
    'Calc.kt': 'private fun unusedKotlin() = 1\n',
    'Calc.scala': 'object Helpers {\n private def unusedScala(): Int = 1\n}\n',
    'Calc.cs': 'class Clr {\n private int UnusedClr() => 1;\n}',
  }
  const javaReflection = {
    'tests/Reflect.java': 'class Reflect { void inspect(Class<?> type) { type.getDeclaredMethods(); } }',
  }
  const clrReflection = {
    'tests/Reflect.cs': 'class Reflect { void Inspect(System.Type type) { type.GetMethods(); } }',
  }
  expect((await analyze(sources)).eligible).toHaveLength(4)
  expect((await analyze({ ...sources, ...javaReflection })).eligible.map((f) => f.name)).toEqual([
    'UnusedClr',
  ])
  const blocked = await analyze({ ...sources, ...javaReflection, ...clrReflection })
  expect(blocked.eligible).toHaveLength(0)
  expect(
    blocked.findings
      .filter((f) => /^unused/i.test(f.name ?? ''))
      .every((f) => f.evidence.join(' ').includes('Dynamic')),
  ).toBe(true)
})

test('respects linked consumers, escaped identifiers and dynamic dispatch', async () => {
  const { eligible } = await analyze({
    'C.java': 'class C {\n private int quiet() { return 1; }\n}',
    'tests/Entry.kt': 'fun use() = "quiet"\n',
    'Ui.cs': 'class Ui {\n private void Bind() {}\n}',
    'screen.xaml': '<Menu Action="Bind" />',
  })
  expect(eligible).toEqual([])
  expect(jvmDynamic('java', 'target.\\u0067one()')).toBe(true)
  expect(jvmDynamic('scala', 'mirror.reflectMethod(symbol)')).toBe(true)
  expect(jvmDynamic('kotlin', 'type.declaredMemberFunctions')).toBe(true)
  expect(jvmDynamic('csharp', 'BindingFlags.NonPublic')).toBe(true)
  expect(jvmDynamic('csharp', '#if UNITY_EDITOR\n#endif')).toBe(true)
})
