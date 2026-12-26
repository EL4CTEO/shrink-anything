import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { sourceFile } from '../src/discover.js'
import { changesFor, digest, normalize, select } from '../src/edits.js'
import { analyze, scan } from '../src/engine.js'
import { visitSyntax } from '../src/languages/parser.js'
import type { Project, Proposal } from '../src/model.js'
import { concisePython } from '../src/reduce/python.js'

function project(text: string, path = 'src/f.py', protectedFile = false): Project {
  const file = sourceFile({ path, protected: protectedFile }, Buffer.from(text))
  return { root: '.', files: [file], warnings: [] }
}

async function rewrite(text: string, path = 'src/f.py') {
  let proposals: Proposal[] = []
  await visitSyntax(path, text, (_, root) => {
    proposals = concisePython(path, text, root)
  })
  const input = project(text, path)
  const findings = select(normalize(input, proposals))
  const changes = changesFor(input, findings)
  const output = changes[0]?.after?.toString() ?? text
  await visitSyntax(path, output, () => {})
  expect(findings.reduce((n, f) => n + f.bytes, 0)).toBe(Buffer.byteLength(text) - Buffer.byteLength(output))
  return { output, findings }
}

const returns = [
  'def decide(flag):',
  '    if flag:',
  '        return result()',
  '    else:',
  '        fallback()',
  '        return other()',
  '',
].join('\n')

describe('Python fallback control flow', () => {
  it('proves complete nested exits without depending on another edit being selected', async () => {
    const source = [
      'def classify(key):',
      '    if key:',
      '        if key.valid:',
      '            return key.id',
      '        else:',
      '            raise ValueError(key)',
      '    else:',
      '        return None',
    ].join('\n')
    const { output, findings } = await rewrite(source)
    expect(findings).toHaveLength(2)
    expect(output).toBe(
      [
        'def classify(key):',
        '    if key:',
        '        if key.valid:',
        '            return key.id',
        '        raise ValueError(key)',
        '    return None',
      ].join('\n'),
    )
    expect((await rewrite(output)).findings).toEqual([])
    const partial = source.replace('raise ValueError(key)', 'log(key)')
    expect((await rewrite(partial)).findings.map((f) => f.line)).toEqual([5])
  })

  it('moves a whole suite after a direct exit without changing its call order', async () => {
    const { output, findings } = await rewrite(returns)
    expect(output).toBe(
      'def decide(flag):\n    if flag:\n        return result()\n    fallback()\n    return other()\n',
    )
    expect(findings).toMatchObject([{ line: 4, rule: 'simplify.python-guard', risk: 'safe' }])
    expect((await rewrite(output)).findings).toEqual([])
  })

  it('checks each preceding branch, including every elif', async () => {
    const source = [
      'async def get(key):',
      '    if key is None:',
      '        raise LookupError(key)',
      '    elif key == 1:',
      '        return await read(key)',
      '    elif key == 2:',
      '        raise ValueError(key)',
      '    else:',
      '        return (',
      '            await fallback(key)',
      '        )',
    ].join('\n')
    expect((await rewrite(source)).output).toBe(
      source.split('    else:')[0] + '    return (\n        await fallback(key)\n    )',
    )
    for (const exit of ['raise LookupError(key)', 'return await read(key)', 'raise ValueError(key)']) {
      const fallthrough = source.replace(exit, 'handle(key)')
      expect((await rewrite(fallthrough)).findings).toEqual([])
    }
  })

  it('leaves the loop else and generator behavior in their original suites', async () => {
    const source = [
      'def active(rows):',
      '    for row in rows:',
      '        if row is None:',
      '            continue',
      '        elif row.done:',
      '            break',
      '        else:',
      '            yield row',
      '    else:',
      '        yield None',
    ].join('\n')
    expect((await rewrite(source)).output).toBe(
      source.replace('        else:\n            yield row', '        yield row'),
    )
  })

  it('folds a single nested if, preserving its own elif and else', async () => {
    const source = [
      'def label(value):',
      '    if first(value):',
      '        result = 1',
      '    else:',
      '        if second(value):',
      '            result = 2',
      '        elif third(value):',
      '            result = 3',
      '        else:',
      '            result = 4',
      '    return result',
    ].join('\n')
    const { findings, output } = await rewrite(source)
    expect(findings).toMatchObject([{ line: 4, rule: 'simplify.python-elif' }])
    expect(output).toBe(
      [
        'def label(value):',
        '    if first(value):',
        '        result = 1',
        '    elif second(value):',
        '        result = 2',
        '    elif third(value):',
        '        result = 3',
        '    else:',
        '        result = 4',
        '    return result',
      ].join('\n'),
    )
    const extra = source.replace('    return result', '        result += 1\n    return result')
    expect((await rewrite(extra)).findings).toEqual([])
  })

  it('handles UTF-16 offsets, CRLF, a BOM and no final newline', async () => {
    const text =
      '\ufeff"⭐🌙"\r\n' +
      returns.replace('flag', 'café').replace('flag', 'café').trimEnd().replaceAll('\n', '\r\n')
    expect((await rewrite(text, 'worker.pyw')).output).toBe(
      text.replace('    else:\r\n        fallback()\r\n        return', '    fallback()\r\n    return'),
    )
  })
})

describe('short-circuit guard combination', () => {
  const guard = (condition: string) =>
    'def accept(x):\n    if ' + condition + ':\n        if ready or pending():\n            record(x)\n'
  it.each(['x is not None', 'x in values', 'x not in blocked', 'not x'])(
    'preserves the outer Boolean test %s',
    async (condition) => {
      const { output, findings } = await rewrite(guard(condition))
      expect(output).toBe(
        'def accept(x):\n    if ' + condition + ' and (ready or pending()):\n        record(x)\n',
      )
      expect(findings).toMatchObject([{ line: 2, rule: 'simplify.python-condition' }])
    },
  )
  it.each([
    'x',
    'f(x)',
    'x == target',
    '0 < x < 5',
    '(x := next(items))',
    'x is y is z',
    'x is ' + 'a'.repeat(80),
  ])('skips an uncertain or long header %s', async (condition) => {
    expect((await rewrite(guard(condition))).findings).toEqual([])
  })
  it('does not merge alternatives or extra outer statements', async () => {
    const simple = guard('x is None')
    for (const text of [
      simple + '    else:\n        done()\n',
      simple + '        else:\n            done()\n',
      simple + '        done()\n',
    ]) {
      expect((await rewrite(text)).findings).toEqual([])
    }
  })
})

describe('Python source boundaries', () => {
  it('avoids source-sensitive decorators in enclosing definitions and moved suites', async () => {
    const indent = (s: string) => s.replace(/^(?=.)/gm, '    ')
    const method = 'class Label:\n' + indent('@staticmethod\n' + returns)
    expect((await rewrite(method)).findings).toHaveLength(1)
    for (const text of [
      '@transform\n' + returns,
      '@wrapper(check=True)\n' + method,
      '@render\ndef outer():\n' + indent(returns),
      returns.replace('fallback()', '@wrap\n        def inner():\n            pass'),
    ])
      expect((await rewrite(text)).findings).toEqual([])
  })

  it.each([
    ['explicit comment', returns.replace('else:', 'else:  # reason')],
    ['inline comment', returns.replace('return result()', 'return result()  # keep')],
    ['type comment', returns.replace('fallback()', 'fallback()  # type: ignore')],
    ['directive', returns.replace('    if', '    # noqa\n    if')],
    ['formatter off', '# fmt: off\n\n' + returns],
    ['source lookup', 'from inspect import getsource\n' + returns],
    ['line inspection', 'from inspect import currentframe\n' + returns],
    ['class line number', returns + 'print(C.__firstlineno__)\n'],
    ['encoding cookie', '# coding: latin-1\n' + returns],
    ['tabs', returns.replaceAll('    ', '\t')],
    ['nonstandard indent', returns.replaceAll('    ', '  ')],
    ['triple-quoted string', returns.replace('fallback()', 'message = """a\n        b"""')],
    [
      'multiline debug f-string',
      returns.replace('fallback()', 'message = f"{(\n            flag\n        )=}"'),
    ],
    ['escaped continuation', returns.replace('fallback()', 'value = 1 + \\\n            2')],
    ['embedded expression', returns.replace('flag:', '(flag := flag):')],
    ['nested exit only', returns.replace('return result()', 'if x:\n            return result()')],
    ['following statement', returns.replace('return result()', 'return result()\n        x = 1')],
    [
      'one-line suite',
      returns.replace('else:\n        fallback()\n        return other()', 'else: return other()'),
    ],
    ['module scope', 'if active:\n    raise SystemExit\nelse:\n    load()\n'],
    ['class scope', 'class C:\n    if active:\n        raise ValueError\n    else:\n        load()\n'],
  ])('skips %s', async (_, text) => {
    expect((await rewrite(text)).findings).toEqual([])
  })

  it('does not trust an incomplete parse or edit stubs', async () => {
    const bad = returns + '\nother = (\n'
    let recovered = false
    await visitSyntax(
      'bad.py',
      bad,
      () => {},
      (_, root) => {
        recovered = true
        expect(concisePython('bad.py', bad, root)).toEqual([])
      },
    )
    expect(recovered).toBe(true)
    expect((await rewrite(returns, 'api.pyi')).findings).toEqual([])
  })

  it('only activates through deep simplification on editable sources', async () => {
    const rule = 'simplify.python-guard'
    const p = project(returns)
    expect(await analyze(p, { only: ['simplify'] })).not.toContainEqual(expect.objectContaining({ rule }))
    for (const setting of [{ deep: true }, { full: true }]) {
      expect(await analyze(p, { ...setting, only: ['simplify'] })).toContainEqual(
        expect.objectContaining({ rule }),
      )
    }
    expect(
      await analyze(project(returns, 'tests/test_data.py', true), { deep: true, only: ['simplify'] }),
    ).toEqual([])
  })
})

// Optional read-only replay on one public checkout. No Python execution.
// The evidence uses CRLF working trees. See docs/python-reductions.md.
const checkout = process.env.SHRINK_PYTHON_CHECKOUT
if (checkout) {
  it('replays the Python reductions against the recorded input and output digests', async () => {
    const analysis = await scan(checkout, { deep: true, only: ['simplify'] })
    const records = JSON.parse(await readFile('docs/evidence/python-unseeded.json', 'utf8'))
    const selected = select(analysis.findings.filter((f) => f.rule.startsWith('simplify.python-')))
    const edits = changesFor(analysis.project, selected)
    const files: string[][] = []
    let bytes = 0
    for (const { path, hash, after } of edits) {
      if (!after) throw new Error('Unexpected deletion')
      const before = await readFile(join(checkout, path))
      expect(digest(before)).toBe(hash)
      expect((await rewrite(after.toString(), path)).findings).toEqual([])
      files.push([path, hash, digest(after)])
      bytes += before.length - after.length
    }
    const changeDigest = digest(JSON.stringify(files))
    expect(records.scans).toContainEqual(
      expect.objectContaining({ changeDigest, files: files.length, edits: selected.length, bytes }),
    )
  }, 60_000)
}
