/** Check for the pinned React Weather App in docs/deps.md.
 * Run via verify --measure dist in a trusted, disposable environment.
 * Vite executes third-party configuration, native addons and esbuild.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, relative } from 'node:path'

const cwd = realpathSync.native('.')
assert.equal(relative(realpathSync.native(tmpdir()), dirname(cwd)), '')
assert.match(basename(cwd), /^shrink-[a-zA-Z0-9]{6}$/)
const stat = (path) => lstatSync(path, { throwIfNoEntry: false })
assert.equal(stat('.git'), undefined, 'Use a disposable verification copy')
assert.equal(stat('dist'), undefined, 'Use --measure dist so every build starts clean')

const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
const manifest = json('package.json')
const lock = json('package-lock.json')
assert.equal(manifest.name, 'weatherapp')
assert.equal(lock.lockfileVersion, 3)
assert.equal(json('node_modules/vite/package.json').version, '6.2.3')

const candidates = ['@fontsource/roboto', '@mui/icons-material', 'react-icons']
function checkInstall() {
  const absent = []
  for (const name of candidates) {
    const path = 'node_modules/' + name
    const declared = Object.hasOwn(manifest.dependencies, name)
    assert.equal(Object.hasOwn(lock.packages[''].dependencies, name), declared, 'Lock declaration: ' + name)
    assert.equal(Object.hasOwn(lock.packages, path), declared, 'Lock path: ' + name)
    const folder = stat(path)
    assert.equal(folder !== undefined, declared, 'Installed path: ' + name)
    if (!declared) absent.push(name)
    else {
      assert.ok(folder.isDirectory(), 'Expected a regular package directory')
      const installed = json(path + '/package.json')
      assert.equal(installed.name, name)
      assert.equal(installed.version, lock.packages[path].version)
    }
  }
  return absent
}
const absent = checkInstall()
assert.ok(absent.length === 0 || absent.length === candidates.length, 'Verify the full selection')

// Keep caches and temporary files local. Node permissions limit the Vite
// process only. Use OS isolation for its native tools and subprocesses.
const temp = join(cwd, '.offline-tmp')
mkdirSync(temp, { recursive: true })
const env = {
  PATH: [
    dirname(process.execPath),
    ...(process.env.SystemRoot ? [join(process.env.SystemRoot, 'System32')] : []),
  ].join(delimiter),
  SystemRoot: process.env.SystemRoot,
  SystemDrive: process.env.SystemDrive,
  HOME: temp,
  USERPROFILE: temp,
  APPDATA: temp,
  LOCALAPPDATA: temp,
  TEMP: temp,
  TMP: temp,
  TMPDIR: temp,
  CI: '1',
  BROWSERSLIST_IGNORE_OLD_DATA: '1',
  NODE_DISABLE_COMPILE_CACHE: '1',
  npm_config_offline: 'true',
  NO_UPDATE_NOTIFIER: '1',
}
const binary = process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild'
env.ESBUILD_BINARY_PATH = join(cwd, 'node_modules/@esbuild', process.platform + '-' + process.arch, binary)
assert.ok(stat(env.ESBUILD_BINARY_PATH)?.isFile(), 'Expected the installed esbuild executable')
// Vite searches for a workspace root up to the filesystem root. Permit
// these three metadata probes without opening parent directories to writes.
const markers = []
for (let dir = dirname(cwd); ; dir = dirname(dir)) {
  for (const file of ['package.json', 'pnpm-workspace.yaml', 'lerna.json']) {
    markers.push('--allow-fs-read=' + join(dir, file))
  }
  if (dir === dirname(dir)) break
}
const args = [
  '--permission',
  '--allow-fs-read=' + cwd,
  '--allow-fs-write=' + cwd,
  ...markers,
  '--allow-addons',
  '--allow-child-process',
  'node_modules/vite/bin/vite.js',
  'build',
  '--config',
  'vite.config.js',
  '--outDir',
  'dist',
]
const build = spawnSync(process.execPath, args, {
  cwd,
  env,
  windowsHide: true,
  encoding: 'utf8',
  timeout: 240_000,
})
if (build.error) throw build.error
assert.equal(build.status, 0, build.stderr || 'Vite build failed')
assert.deepEqual(checkInstall(), absent)

// Independent reference from a clean install of 452824e2836a4ecdf47cb4a1a09617fe88d68e79.
const expected = {
  'assets/index-DIJxMns-.js': '35eb601939a016ec46197ddbbaa94d214ecc1848493da5ebaf9324aa488c5234',
  'assets/index-DQr7hDho.css': '83c3153628801e661ea865c7db01657d8e9f7653a46c9983fe22bdf7e9319208',
  'index.html': '38bd42546933a4dd75401cf78049497b5a02c423d3ff28c20fc3fcef0245e48d',
  'vite.svg': '4a748afd443918bb16591c834c401dae33e87861ab5dbad0811c3a3b4a9214fb',
}
const actual = {}
assert.ok(stat('dist')?.isDirectory())
for (const name of readdirSync('dist', { recursive: true })) {
  const path = join('dist', name)
  const entry = lstatSync(path)
  if (entry.isDirectory()) continue
  assert.ok(entry.isFile(), 'Unexpected special output')
  const key = name.replaceAll('\\', '/')
  assert.ok(Object.hasOwn(expected, key), 'Unexpected output: ' + key)
  actual[key] = hash('sha256', readFileSync(path))
}
assert.deepEqual(actual, expected)
console.log(JSON.stringify({ absent, matchingFiles: Object.keys(actual).length }))
