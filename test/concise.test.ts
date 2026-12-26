import { expect, test } from 'vitest'
import { changesFor, digest, normalize, select } from '../src/edits.js'
import { analyzeReductions } from '../src/reduce/index.js'
import { checkSyntax } from '../src/semantic/compiler.js'
import { runInNewContext } from 'node:vm'

async function reduce(text: string, concise = true, path = 'app.js') {
  const project = {
    root: '.',
    warnings: [],
    files: [{ path, text, ext: '.js', protected: false, bytes: Buffer.byteLength(text), hash: digest(text) }],
  }
  const all = await analyzeReductions(project, { concise })
  const picked = select(normalize(project, all))
  const changes = changesFor(project, picked)
  return { picked, project, changes, after: changes[0]?.after?.toString() }
}

test('direct expressions retain object keys, sequencing, evaluation count and Unicode offsets', async () => {
  const text = `\uFEFFconst title='🤖'
let total = 0
const result = [2,3,7].map(n => { return { title: title, count: n * 2 } })
const last = (n => { return total++, n + 4 })(8)
const copy = { title: title, result:result, last, total }
JSON.stringify(copy)`
  const { after, project, changes, picked } = await reduce(text)
  expect(picked.filter((f) => f.rule === 'simplify.concise-arrow')).toHaveLength(2)
  expect(picked.filter((f) => f.rule === 'simplify.shorthand')).toHaveLength(2)
  expect(after).toContain('n => ({ title: title, count: n * 2 })')
  expect(after).toContain('n => (total++, n + 4)')
  expect(after).toContain('{ title, result, last, total }')
  expect(runInNewContext(after!)).toEqual(runInNewContext(text))
  expect(await checkSyntax(project, changes)).toEqual([])
})

test('comments, automatic semicolon boundaries and computed or special keys prevent a rewrite', async () => {
  const text = `const api = { __proto__: __proto__, x: y, [key]: key, "name": name, label: /* keep */ label }
const comment = input => { /* preserve */ return input }
const early = () => { return
  42
}
const more = () => { const val = input; return val }
const optional = x => { return x.value }
;const bad = () => {return /*why*/ 2}
`
  const result = await reduce(text.replace('\n;const', '\nconst'))
  expect(result.picked).toEqual([])
})
test('new spellings require the explicit deep pass', async () => {
  const sample = 'const greet = a => { return a.value; }; const item = { greet: greet };'
  expect((await reduce(sample, false)).picked).toEqual([])
  expect((await reduce(sample)).after).toBe('const greet = a => a.value; const item = { greet };')
  expect((await reduce('/* @keep */' + sample)).picked).toEqual([])
})
test('TSX and typed arrows stay parseable, even inside a JSX expression', async () => {
  const text = 'const view = <section>{list.map((x: Model) => { return render(x) })}</section>'
  const { project, changes, after } = await reduce(text, true, 'sample.tsx')
  expect(after).toContain('=> render(x)')
  expect(await checkSyntax(project, changes)).toEqual([])
})

test('preserves NoIn contexts and leaves explicit source observers alone', async () => {
  const loop = 'let ok=false; for(let f=()=>{return "a" in { a: 2 };}; !ok; ){ok=f()} ok'
  const { after } = await reduce(loop)
  expect(after).toContain('=>("a" in { a: 2 })')
  expect(runInNewContext(after!, {}, { timeout: 1000 })).toBe(true)
  for (const tail of [
    'f.toString()',
    'f?.toString()',
    'f["toString"]()',
    'Function.prototype.toString.call(f)',
  ]) {
    expect((await reduce('const f = () => {return 1}; ' + tail)).picked).toEqual([])
  }
})
