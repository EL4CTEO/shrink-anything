import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { optimizeBundle, type BundleOptions } from '../src/bundle/index.js'
import { planImports } from '../src/bundle/imports.js'
import { discover } from '../src/discover.js'
import { bundleChanges, changesFor } from '../src/edits.js'
import { undo } from '../src/transaction/index.js'

function app(files: Record<string, string>) {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'shrink imports ')))
  onTestFinished(() => rmSync(parent, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(parent, 'app')
  const write = (path: string, text: string) => {
    const dest = join(root, path)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, text)
  }
  write('node_modules/zod/package.json', JSON.stringify({ name: 'zod', version: '4.6.7' }))
  write(
    'node_modules/zod/index.js',
    'import * as z from "./external.js"; export * from "./external.js"; export { z, z as default };',
  )
  write(
    'node_modules/lucide-react/package.json',
    JSON.stringify({ name: 'lucide-react', version: '1.96.0', module: 'dist/esm/lucide-react.mjs' }),
  )
  write(
    'node_modules/lucide-react/dist/esm/lucide-react.mjs',
    [
      "import * as index from './icons/index.mjs';",
      'export { index as icons };',
      "export { default as Camera } from './icons/camera.mjs';",
      "export { default as Home } from './icons/house.mjs';",
      "export { default as Broken } from './icons/broken.mjs';",
    ].join('\n'),
  )
  write(
    'node_modules/lucide-react/dist/esm/icons/index.mjs',
    [
      "export { default as Camera } from './camera.mjs';",
      "export { default as Broken } from './other.mjs';",
    ].join('\n'),
  )
  for (const [name, text] of Object.entries(files)) write(name, text)
  return { root, write, patch: join(parent, 'verified.patch') }
}
const schema = "import { z } from 'zod'\nexport const key = z.string()\n"

test('skips workspace aliases, inherited compiler remaps, browser replacements and local package collisions', async () => {
  const { root, write } = app({ 'schema.ts': schema })
  const files = [
    ['tsconfig.json', '{"extends":"./shared.json"}'],
    ['shared.json', '{"compilerOptions":{"paths":{"zo*":["./custom.ts"]}}}'],
    ['vite.config.mjs', 'export default {resolve:{alias:{zod:"./custom.ts"}}}'],
    ['package.json', '{"browser":{"zod":"./other.ts"}}'],
    ['src/zod/index.ts', 'export * from "zod/v4"'],
  ]
  write(files[0][0], files[0][1])
  for (const [name, text] of files.slice(1)) {
    write(name, text)
    const result = await planImports(await discover(root))
    expect(result.candidates, name).toEqual([])
    expect(result.skipped[0].reason).toContain('redirect')
    rmSync(join(root, name))
  }
  write('tsconfig.json', '{"compilerOptions":{"paths":{"#app/*":["src/*"]}}}')
  expect((await planImports(await discover(root))).candidates).toHaveLength(1)
})

test('preserves decorator metadata and never assumes an ESM default for Zod Mini', async () => {
  const decorated = '@marker export class Service { constructor(input:z.ZodString){} }'
  const { root } = app({
    'decorator.ts': schema + decorated,
    'class.ts': 'import * as z from "zod"\nconst { string } = z\nexport const key=string()\n' + decorated,
    'property.ts': schema + 'export class Service { @marker value!: z.ZodString }',
    'node_modules/zod/mini/index.js':
      'import * as z from "../v4/mini/external.js"; export * from "../v4/mini/external.js"; export { z };',
    'default.ts': 'import z from "zod/mini"; export const key=z.string()',
    'named.ts': 'import { z } from "zod/mini"; export const key=z.string()',
  })
  const project = await discover(root)
  const { candidates, skipped } = await planImports(project)
  expect(skipped).toHaveLength(4)
  expect(bundleChanges(project, candidates).map((x) => x.path)).toEqual(['named.ts'])
})

test('namespace lifting requires an adjacent simple const pattern with direct calls and type-only leftovers', async () => {
  const head = 'import * as z from "zod"\n'
  const bad = [
    'let { object } = z; object({})',
    'const { object = fallback }=z; object({})',
    'const { object: make }=z; make({})',
    'const { object, ...other }=z; object({})',
    'const { object }=z; object({}); console.log(z)',
    'const { object }=z; const make = object',
    'object({}); const { object }=z',
    '/* explanation */ const { object }=z; object({})',
  ]
  const { root } = app({
    ...Object.fromEntries(bad.map((s, i) => [i + '.ts', head + s])),
    'config.ts':
      head +
      'const { object, string }=z\nconst schema=object({name:string()})\nexport type Config=z.infer<typeof schema>',
  })
  const project = await discover(root)
  const { candidates } = await planImports(project)
  const changes = bundleChanges(project, candidates)
  expect(changes).toHaveLength(1)
  expect(changes[0].after?.toString()).toContain(
    'import type * as z from "zod"\nimport { object, string } from "zod"\nconst schema',
  )
})
const config: BundleOptions = {
  measure: 'dist',
  argv: [process.execPath, 'check.cjs'],
  maxRuns: 3,
  timeoutMs: 10000,
}
const build = `
  const fs=require('node:fs')
  const changed=fs.readFileSync('app.ts','utf8').includes('string as zString')
  fs.mkdirSync('dist')
  fs.writeFileSync('dist/a.js','xyz'.repeat(changed?100:1000))
  console.log('Tests: 8 passed')
`

test('named factories preserve erased types, mixed imports, BOM, local aliases and CRLF', async () => {
  const { root } = app({
    'schema.ts':
      "\ufeffimport { z as s, type ZodType } from 'zod';\r\nconst sString=42;\r\nexport const x=s.string();\r\ntype T=s.infer<typeof x>;\r\n",
    'app.ts': schema,
    'other.ts': "import z from 'zod'; const t=z.iso.datetime();",
    'wrapped.js': "import { z } from 'zod'; exported(z['string'])",
    'tests/fixture.ts': schema,
  })
  const project = await discover(root)
  const { candidates, skipped } = await planImports(project)
  expect(candidates).toHaveLength(1)
  expect(skipped).toHaveLength(1)
  expect(() => changesFor(project, candidates)).toThrow(/does not shrink/)
  const edits = bundleChanges(project, candidates)
  expect(edits.map((e) => e.path)).toEqual(['app.ts', 'other.ts', 'schema.ts'])
  expect(edits[1].after?.toString()).toContain('iso as zIso')
  const updated = edits[2].after!.toString()
  expect(updated).toContain('\ufeffimport { type z as s, string as sString2, type ZodType }')
  expect(updated).toContain('sString2();\r\ntype T=s.infer')
})

test('shadows, namespace escapes, optional and computed access, mutation, comments and unknown calls stay untouched', async () => {
  const examples = [
    'const y=z',
    'export { z }',
    'z[key]()',
    'z?.string()',
    'z.string?.()',
    'z.missing()',
    'z.string = foo',
    'z /* note */ .string()',
    'eval("z.any()")',
    'function shadow(z:any){return z.string()}',
    'const y = z.string',
    'const y = z.parse()',
    'z.core.fn()',
    'const {hello} = z',
  ]
  const { root } = app(
    Object.fromEntries(examples.map((example, i) => ['file' + i + '.ts', schema + example])),
  )
  const result = await planImports(await discover(root))
  expect(result.candidates).toEqual([])
  expect(result.skipped).toHaveLength(examples.length)
})

test('requires a matching icon module in both installed ESM export tables', async () => {
  const base = "import { icons } from 'lucide-react'; "
  const { root } = app({
    'menu.tsx': base + 'const Camera = 0; export const view = <icons.Camera/>',
    'alias.jsx': base + 'export const item = icons.Home',
    'mismatch.js': base + 'export const item = icons.Broken',
    'dynamic.js': base + 'export const item = icons[key]',
  })
  const project = await discover(root)
  const result = await planImports(project)
  expect(result.skipped).toHaveLength(3)
  const edits = bundleChanges(project, result.candidates)
  expect(edits).toHaveLength(1)
  expect(edits[0].after?.toString()).toContain('Camera as LucideCamera')
  expect(edits[0].after?.toString()).toContain('<LucideCamera/>')
})

test('all aggregate bindings count, even when only one could be rewritten', async () => {
  const { root } = app({
    'double.ts':
      "import { z } from 'zod'; import { z as other } from 'zod'; export const a=z.string(); export const b=other.number()",
    'indirect.ts':
      "import { z as first } from 'zod'; import { z as second } from 'zod'; export const a=first.string(); export const b=Object.keys(second)",
    'combined.ts':
      "import { z, z as other } from 'zod'; export const a=z.string(); export const b=other.number()",
    'type.ts': "import type { z as types } from 'zod'; import { z } from 'zod'; export const a=z.string()",
  })
  const result = await planImports(await discover(root))
  expect(result.skipped).toHaveLength(3)
  expect(result.skipped.every((s) => s.reason.includes('Multiple aggregate'))).toBe(true)
  expect(result.candidates.map((c) => c.path)).toEqual(['type.ts'])
})

test('independent verified changes can produce a patch or an undoable transaction, never both', async () => {
  const { root, patch } = app({ 'app.ts': schema, 'check.cjs': build })
  const result = await optimizeBundle(root, { ...config, patch })
  expect(result.status).toBe('verified')
  expect(result.sourceDeltaBytes).toBeGreaterThan(0)
  expect(result.measurement?.saved?.bytes).toBe(2700)
  expect(result.confirmation?.measurement).toEqual(result.verification.measurement)
  expect(readFileSync(patch, 'utf8')).toContain('string as zString')
  expect(readFileSync(join(root, 'app.ts'), 'utf8')).toBe(schema)
  await expect(optimizeBundle(root, { ...config, patch, write: true })).rejects.toThrow(/Choose/)
  await expect(optimizeBundle(root, { ...config, expect: 'stale' })).rejects.toThrow(/changed/)
  await expect(
    optimizeBundle(root, { ...config, expect: result.fingerprint, minGzipSaved: 42 }),
  ).rejects.toThrow(/changed/)
  const written = await optimizeBundle(root, { ...config, write: true, expect: result.fingerprint })
  expect(written.session).toBeDefined()
  expect(readFileSync(join(root, 'app.ts'), 'utf8')).toContain('zString')
  await undo(root, written.session!.id)
  expect(readFileSync(join(root, 'app.ts'), 'utf8')).toBe(schema)
}, 60000)

test('unstable content with identical byte lengths cannot produce a verified patch', async () => {
  const { root, patch } = app({
    'app.ts': schema,
    'check.cjs': build + "\nfs.writeFileSync('dist/b.js',String(process.pid).padStart(16,'0'))",
  })
  const result = await optimizeBundle(root, { ...config, patch })
  expect(result.status).toBe('unstable')
  expect(result.measurement).toBeUndefined()
  expect(existsSync(patch)).toBe(false)
  expect(existsSync(join(root, '.shrink'))).toBe(false)
}, 30000)

test('the same build bytes cannot authorize a different accepted change', async () => {
  const { root, patch } = app({
    'app.ts': schema,
    'icons.ts': "import { icons } from 'lucide-react'; export const active = icons.Camera",
    'check.cjs': `
      const fs=require('node:fs')
      const changed=fs.readFileSync('app.ts','utf8').includes('string as zString')
      const icons=fs.readFileSync('icons.ts','utf8').includes('icons.Camera')
      const web=process.env.SHRINK_TEST_BUILD_VARIANT==='web'
      const size=500+(web?(icons?1500:0)+(changed?3000:0):(changed?0:1500)+(icons?0:3000))
      fs.mkdirSync('dist')
      fs.writeFileSync('dist/app.js','x'.repeat(size))
      console.log('Tests: 2 passed')
    `,
  })
  const prev = process.env.SHRINK_TEST_BUILD_VARIANT
  try {
    process.env.SHRINK_TEST_BUILD_VARIANT = 'web'
    const first = await optimizeBundle(root, config)
    expect(first.verification.accepted).toHaveLength(1)
    expect(first.measurement?.saved?.bytes).toBe(1500)
    process.env.SHRINK_TEST_BUILD_VARIANT = 'server'
    await expect(optimizeBundle(root, { ...config, expect: first.fingerprint, patch })).rejects.toThrow(
      /accepted changes/,
    )
    expect(existsSync(patch)).toBe(false)
    expect(readFileSync(join(root, 'app.ts'), 'utf8')).toBe(schema)
  } finally {
    if (prev === undefined) delete process.env.SHRINK_TEST_BUILD_VARIANT
    else process.env.SHRINK_TEST_BUILD_VARIANT = prev
  }
}, 60000)

test('a raw improvement with worse gzip rejects the entire import group', async () => {
  const { root, patch } = app({
    'app.ts': schema,
    'check.cjs': build.replace(
      "'xyz'.repeat(changed?100:1000)",
      "changed?'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz':'X'.repeat(100)",
    ),
  })
  const result = await optimizeBundle(root, { ...config, patch })
  expect(result.status).toBe('rejected')
  expect(result.verification.trials[0].check.reason).toMatch(/gzip/)
  expect(existsSync(patch)).toBe(false)
  expect(result.measurement).toBeUndefined()
}, 30000)
