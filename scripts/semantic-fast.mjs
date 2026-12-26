// Assemble a self-contained code-only workload. No service is contacted, no
// checkout is modified and no change is applied by this preparation script.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { basename, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
if (args.length !== 4)
  throw Error(
    'Use <new output dir> <built 1.0.0 checkout> <Vue checkout> <esbuild install>. See docs/semantics-15.md.',
  )
const [output, old, vue, tools] = args.map((s) => resolve(s))
const current = resolve(import.meta.dirname, '..')
const git = (...args) =>
  execFileSync('git', ['--no-optional-locks', '-C', vue, ...args], { encoding: 'utf8' }).trim()
assert.equal(git('rev-parse', 'HEAD'), '2f58b13776679d67f1de87f45e148d72ea73ef9e')
assert.equal(git('status', '--porcelain'), '')
const read = (path) => JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
assert.equal(read(old).name, '@el4cteo/shrink-anything')
assert.equal(read(old).version, '1.0.0')
assert.equal(read(current).version, '1.5.0')
const { version, buildSync } = createRequire(join(tools, 'package.json'))('esbuild')
assert.equal(version, '0.28.2')
for (const base of [old, current]) assert.equal(read(join(base, 'node_modules/typescript')).version, '7.1.2')
mkdirSync(output)
const root = realpathSync(output)
const project = join(root, 'bench')
mkdirSync(project)
const copy = (from, to) =>
  cpSync(from, join(project, to), {
    recursive: true,
    errorOnExist: true,
    force: false,
    filter: (path) => basename(path) !== '.git',
  })
for (const name of ['discover.js', 'edits.js']) copy(join(old, 'dist', name), name)
for (const name of ['@typescript', 'typescript', 'ignore', 'jsonc-parser'])
  copy(join(old, 'node_modules', name), 'node_modules/' + name)
copy(vue, 'case')
for (const [base, outfile] of [
  [old, join(project, 'analyzer.mjs')],
  [current, join(root, 'candidate.mjs')],
])
  buildSync({
    absWorkingDir: current,
    entryPoints: [join(base, 'dist/semantic/index.js')],
    outfile,
    format: 'esm',
    target: 'node26',
    platform: 'node',
    bundle: true,
    packages: 'external',
    legalComments: 'inline',
  })
writeFileSync(
  join(project, 'package.json'),
  JSON.stringify({ name: 'shrink-semantic-benchmark', private: true, type: 'module' }),
)
writeFileSync(
  join(project, 'bench.mjs'),
  `import {digest} from './edits.js'
import {discover} from './discover.js'
import {analyzeSemantic} from './analyzer.mjs'
const project = await discover('case')
const result = await analyzeSemantic(project,['code'])
const files=project.files.map(f=>[f.path, f.protected,f.hash])
console.log(JSON.stringify({scanned:files.length, found:result.length, warnings:project.warnings.length,input:digest(JSON.stringify(files)),output:digest(JSON.stringify([project.warnings,result]))}))
`,
)
const run = () =>
  execFileSync(process.execPath, ['bench.mjs'], { cwd: project, encoding: 'utf8', timeout: 120000 })
const expected = JSON.parse(run())
assert.equal(expected.scanned, 710)
assert.equal(expected.found, 1)
assert.equal(expected.warnings, 0)
writeFileSync(
  join(project, 'test.mjs'),
  `import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
const actual = JSON.parse(execFileSync(process.execPath,['bench.mjs'],{encoding:'utf8'}))
assert.deepEqual(actual, ${JSON.stringify(expected)})
`,
)
console.log(JSON.stringify({ project, candidate: join(root, 'candidate.mjs'), expected }, null, 2))
