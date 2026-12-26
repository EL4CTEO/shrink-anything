import { describe, expect, it } from 'vitest'
import type { Project } from '../src/model.js'
import { analyzeReductions } from '../src/reduce/index.js'

function project(files: Record<string, string | null>): Project {
  return {
    root: '.',
    warnings: [],
    files: Object.entries(files).map(([path, text]) => ({
      path,
      text,
      bytes: Buffer.byteLength(text ?? ''),
      hash: '',
      protected: path.includes('protected'),
      ext: path.slice(path.lastIndexOf('.')),
    })),
  }
}

async function findings(files: Record<string, string>) {
  const input = project(files)
  const results = await analyzeReductions(input)
  expect(input.warnings).toEqual([])
  for (const result of results) {
    expect(result.risk).toBe('review')
    expect(result.edits).toBeUndefined()
    expect(result.bytes).toBeGreaterThanOrEqual(0)
    expect(result.evidence.length).toBeGreaterThan(0)
  }
  return results
}

const body = '{ const text = raw.trim(); return text.toLowerCase(); }'
const original = `function clean(raw) ${body}`

describe('matching function bodies', () => {
  it('groups all matches in stable order, ignoring whitespace and comments', async () => {
    const input = {
      'z.ts': 'const three = (raw: string) => {const text=raw.trim()\nreturn text.toLowerCase()}',
      'a.js': `// 🔎\n${original}\nfunction two(raw) ${body.replace('const', '/* comment */ const')}`,
    }
    const results = await findings(input)
    const copies = results.filter((r) => r.kind === 'duplicate')
    expect(copies).toHaveLength(1)
    expect(copies[0]).toMatchObject({
      rule: 'duplicate.body',
      path: 'a.js',
      line: 2,
      name: 'clean',
      related: [
        { path: 'a.js', line: 3, name: 'two' },
        { path: 'z.ts', line: 1, name: 'three' },
      ],
    })
    expect(copies[0].bytes).toBeGreaterThan(Buffer.byteLength(body))
    expect(await findings({ 'a.js': input['a.js'], 'z.ts': input['z.ts'] })).toEqual(results)
  })

  it('renames typed parameters and local bindings consistently across methods and arrows', async () => {
    const results = await findings({
      'a.ts': 'class A { clean(raw: string) ' + body + ' }',
      'b.tsx': 'const tidy = input => {const value = input.trim(); return value.toLowerCase()}',
    })
    expect(results).toContainEqual(expect.objectContaining({ rule: 'duplicate.structure', name: 'clean' }))
  })

  it('normalizes Python bindings without erasing attributes or keyword labels', async () => {
    const results = await findings({
      'a.py': `
def clean(raw: str):
    text = raw.strip()
    return save(text=text.lower())
def tidy(item):
    result = item.strip()
    return save(text=result.lower())
def different(item):
    result = item.strip()
    return save(result=result.lower())
def also_different(item):
    result = item.result()
    return save(text=result.lower())
`,
    })
    expect(results.filter((r) => r.kind === 'duplicate')).toMatchObject([
      {
        rule: 'duplicate.structure',
        line: 2,
        related: [{ name: 'tidy', line: 5 }],
      },
    ])
  })

  it('distinguishes Python global assignments and updates to different parameters', async () => {
    const results = await findings({
      'globals.py': `
def first():
    global total
    total = source()
    return total + 1
def second():
    global count
    count = source()
    return count + 1
def local():
    global total
    amount = source()
    return amount + 1
def left(a, b):
    a = a * 2
    return a + 1
def right(a, b):
    b = b * 2
    return b + 1
`,
    })
    expect(results).toEqual([])
  })

  it('respects loop scopes and captures in a nested callback', async () => {
    const results = await findings({
      'loops.ts': `
function foo(rows) {
  const out = []
  for (let i=0; i<rows.length; i++) out.push(rows[i].map(x => x+i))
  return out
}
function bar(items) {
  const arr = []
  for (let k=0; k<items.length; k++) arr.push(items[k].map(y => y+k))
  return arr
}
function distinct(items) {
  const arr = []
  for (let k=0; k<items.length; k++) arr.push(items[k].map(y => y+j))
  return arr
}
`,
    })
    expect(results).toMatchObject([{ rule: 'duplicate.structure', name: 'foo', related: [{ name: 'bar' }] }])
  })

  it('can compare complete functions alongside TypeScript variance annotations', async () => {
    const results = await findings({
      'a.ts': 'interface Sink<in T = never>{ save(value:T):void }\n' + original,
      'b.ts': 'interface Source<out T>{ load():T }\n' + original,
    })
    expect(results).toMatchObject([{ rule: 'duplicate.body', name: 'clean', line: 2 }])
  })

  it('preserves binding identity, free names, operators, literal contents and shorthand keys', async () => {
    const base = 'const score = scale(left + right); return write("a  b", {score}, left);'
    const variants = [
      base,
      base.replace('scale', 'other'),
      base.replace('+', '-'),
      base.replace('a  b', 'a b'),
      base.replace('left + right', 'right + left'),
      base.replaceAll('score', 'total'),
      base.replace(', left);', ', right);'),
    ]
    const source = variants.map((s, i) => `function f${i}(left, right) { ${s} }`).join('\n')
    expect(await findings({ 'a.js': source })).toEqual([])
  })

  it('keeps syntax boundaries, including JS automatic semicolon insertion', async () => {
    const source = 'function a(x){const value=x.toString();return value.toUpperCase()}'
    const split = source.replace('a(x)', 'b(x)').replace('return ', 'return\n')
    expect((await findings({ 'a.js': source + '\n' + split })).filter((r) => r.kind === 'duplicate')).toEqual(
      [],
    )
  })

  it('suppresses trivial getters, short arithmetic, and nested reports already covered by a match', async () => {
    const source =
      'class C { get a(){return this.value} get b(){return this.value} }\n' +
      'function incr(a){return a+1} function add1(b){return b+1}\n' +
      `function a() { ${original} return clean("text"); }\nfunction b() { ${original} return clean("text"); }`
    const results = await findings({ 'a.js': source })
    expect(results.filter((r) => r.kind === 'duplicate')).toMatchObject([
      { name: 'a', related: [{ name: 'b' }] },
    ])
  })

  it.each([
    ['go', 'package a\nfunc one(x int) int { a := x * 2; return a + 1 }'],
    ['rs', 'fn one(x: i32) -> i32 { let y = x * 2; y + 1 }'],
    ['c', 'int one(int x){ int a = x * 2; return a + 1; }'],
    ['java', 'class A { int one(int x){ int a = x * 2; return a + 1; } }'],
  ])('supports exact bodies in .%s', async (ext, source) => {
    const results = await findings({ ['a.' + ext]: source, ['b.' + ext]: source.replace('one', 'two') })
    expect(results).toMatchObject([{ rule: 'duplicate.body', name: 'one', related: [{ name: 'two' }] }])
  })

  it('skips protected, binary, malformed and unsupported sources while still processing valid code', async () => {
    const input = project({
      'protected.js': original,
      'binary.js': null,
      'nothing.txt': original,
      'broken.ts': original + 'function invalid(',
      'a.js': original,
      'b.js': original,
    })
    expect(await analyzeReductions(input)).toMatchObject([{ path: 'a.js', related: [{ path: 'b.js' }] }])
    expect(input.warnings.join(' ')).toContain('broken.ts')
  })
})

describe('simplifications for review', () => {
  it('recognizes only direct forwarding without argument changes', async () => {
    const results = await findings({
      'a.ts': `
const simple = (a,b) => target(a,b)
const swap = (a,b) => target(b,a)
function dropped(a,b){return target(a)}
function wrap(a){return target.call(a)}
function typed(a: number){return target(a)}
const publicAdapter: Handler = (arg) => target(arg)
const optional = arg => target?.(arg)
async function wait(a){return target(a)}
function self(a){return self(a)}
function hasDefault(a=0){return target(a)}
function f(op){return op(op)}
`,
      'b.py': `
def actual(value):
    return store(value)
@trace
def decorated(value):
    return store(value)
def forward(x):
    return store(value=x)
`,
    })
    const wrappers = results.filter((r) => r.rule === 'simplify.forwarder')
    expect(wrappers.map((r) => r.name).sort()).toEqual(['actual', 'simple'])
  })

  it('reports the final assignment only for a simple local used once', async () => {
    const results = await findings({
      'a.ts': `
function read(a){ const value = load(a); return value }
function typed(a){ const value: string = load(a); return value }
function captured(){ const value = () => value; return value }
function used(){ console.log(value); const value = load(); return value }
function already(){ return load() }
`,
      'b.py': 'def save(a):\n    result = persist(a)\n    return result',
    })
    expect(
      results
        .filter((r) => r.rule === 'simplify.return-temp')
        .map((r) => r.name)
        .sort(),
    ).toEqual(['read', 'save'])
  })

  it('distinguishes opposite boolean returns and identical branches, preserving coercion', async () => {
    const results = await findings({
      'a.js': `
function check(a){ if (a) return true; else return false }
function effect(a){ if(a) run(); else run(); }
function mixed(a){if(a) return true; else return 0}
function guards(a){if(!a) return false; if(!a.ok) return false; return true}
`,
      'b.py': `def test(item):
    if item:
        return False
    return True
def other(item):
    if item:
        return True
    elif extra():
        return False
    return False`,
    })
    const boolean = results.filter((r) => r.rule === 'simplify.boolean-return')
    expect(boolean).toHaveLength(2)
    expect(boolean.flatMap((r) => r.evidence).join(' ')).toContain('!!(condition)')
    expect(boolean.flatMap((r) => r.evidence).join(' ')).toContain('not (condition)')
    expect(results.filter((r) => r.rule === 'simplify.identical-branches')).toMatchObject([{ line: 3 }])
  })
})
