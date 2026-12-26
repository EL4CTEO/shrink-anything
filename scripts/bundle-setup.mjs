// Assemble fixtures from already installed pinned packages and upstream sources.
// This script never runs the target projects or their installation hooks.
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
if (args.length !== 5)
  throw Error(
    'Expected new cases dir, SDK install, menu tools, menu-links.js and v1.0.0 source. See docs/bundle.md.',
  )
const dest = resolve(args[0])
const [ai, menu, file, v1] = args.slice(1).map((p) => realpathSync(p))
const read = (path) => JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
const providers = {
  perplexity: '5.0.45',
  xai: '5.0.60',
  'openai-compatible': '3.0.103',
  fireworks: '3.0.107',
}
const sdk = {
  zod: '4.6.7',
  '@ai-sdk/provider': '4.0.40',
  '@ai-sdk/provider-utils': '5.0.91',
  '@workflow/serde': '4.1.0',
  '@standard-schema/spec': '1.1.0',
  'eventsource-parser': '3.1.1',
  'json-schema': '0.4.0',
}
const react = { 'lucide-react': '0.363.0', react: '18.3.1', 'react-dom': '18.3.1', scheduler: '0.23.2' }
const pins = (where, items) => {
  for (const [name, version] of Object.entries(items)) {
    const pkg = read(join(where, 'node_modules', name))
    assert.equal(pkg.name, name)
    assert.equal(pkg.version, version, name + ' should be pinned to ' + version)
  }
}
pins(ai, {
  ...sdk,
  esbuild: '0.28.2',
  ...Object.fromEntries(Object.entries(providers).map(([k, v]) => ['@ai-sdk/' + k, v])),
})
pins(menu, { ...react, esbuild: '0.21.5' })
assert.equal(
  hash('sha256', readFileSync(file)),
  '8adf4d8b0b9d94be91db3f49dbda84ece0e395c71bcc2994005644a5966c9341',
  'Use the exact raw menu-links.js from the pinned revision, with LF',
)
assert.equal(read(v1).name, '@el4cteo/shrink-anything')
assert.equal(read(v1).version, '1.0.0')
mkdirSync(dest)
for (const key of [...Object.keys(providers), 'menu', 'shrink']) {
  const target = join(dest, key)
  const copy = (base, name, to = name) =>
    cpSync(join(base, name), join(target, to), { recursive: true, errorOnExist: true, force: false })
  mkdirSync(target)
  let deps = Object.keys(sdk)
  if (key === 'menu') {
    cpSync(file, join(target, 'menu-links.js'))
    copy(menu, 'package.json')
    deps = Object.keys(react)
  } else if (key === 'shrink') {
    for (const f of ['src/edits.ts', 'src/model.ts', 'src/transaction']) copy(v1, f)
    deps = ['zod']
  } else {
    const source = join(ai, 'node_modules/@ai-sdk', key)
    for (const f of ['src', 'package.json']) copy(source, f)
    if (key === 'fireworks') deps.push('@ai-sdk/openai-compatible')
  }
  for (const name of deps) copy(key === 'menu' ? menu : ai, 'node_modules/' + name)
  console.log('Prepared', key)
}
