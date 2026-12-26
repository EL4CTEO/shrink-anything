#!/usr/bin/env node
// The pinned inputs of the 14-project field run. Never resolve a moving ref.
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const pins = [
  ['colinhacks/zod', '43ef1883df72bf73116cd49c5f9e5be057a6ced1'],
  ['vuejs/core', '2f58b13776679d67f1de87f45e148d72ea73ef9e'],
  ['vitejs/vite', '744c1c3c6a98234674b51a081467c4c17e16337f'],
  ['expressjs/express', '43fca52d28a422c8be48fd489cbd4f2d6152bab6'],
  ['pallets/flask', '49943b5a94413a530761350f04e896f76e8d620e'],
  ['gin-gonic/gin', '27797b1555615c36e807deaa7fe0b8623475c425'],
  ['tokio-rs/axum', 'de3d9b5265bcf389a9e3a2763fec1b3768c56bc1'],
  ['axios/axios', '336118113ba94460b58e93842315e8701163ab9f'],
  ['psf/requests', '76dfda3dbbe33933fa68700320ad889a3b97aa6a'],
  ['reduxjs/redux-toolkit', '69820b1eeba213891b8b32c113358c8b748801c6'],
  ['developit/mitt', '6b41670516ed8e8b738612f60491995470aa63b3'],
  ['ai/nanoid', '194748e3074ecf4252bde95afabf28141b83aade'],
  ['google/uuid', '2d3c2a9cc518326daf99a383f07c4d3c44317e4d'],
  ['more-itertools/more-itertools', 'dee080e17b6f9130c3e381f49578caa258e08a36'],
]
const projects = new Map(
  pins.map(([project, sha]) => {
    if (!/^[\w-]+\/[\w-]+$/.test(project) || !/^[0-9a-f]{40}$/.test(sha))
      throw new Error('Invalid project pin')
    const name = project.split('/')[1]
    return [name, { name, sha, url: `https://github.com/${project}.git` }]
  }),
)

const help = `Usage: node scripts/field-setup.mjs [--check | --fetch] [directory] [names...]

Default   Verify existing checkouts and preview missing clones. No downloads or writes.
--check   Require all selected checkouts to be present, clean and pinned. Offline.
--fetch   Clone only missing projects at the pinned commits. Requires Git clone --revision.
-h, --help  Show this help.

Directory defaults to ../field relative to the current working directory.
Names default to all projects: ${[...projects.keys()].join(', ')}.

  node scripts/field-setup.mjs ../field
  node scripts/field-setup.mjs --check ../field zod mitt
  node scripts/field-setup.mjs --fetch ../field

No package installs, project scripts, submodules or benchmark runs.
Existing directories are never updated or replaced.`

// Ignore ambient Git overrides, templates, credentials and global filters.
// Only the explicit clone operation has an allowed transport.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
function git(cwd, args, network = false) {
  const result = spawnSync(
    'git',
    [
      '--no-optional-locks',
      '--no-replace-objects',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.autocrlf=true',
      '-c',
      'credential.helper=',
      '-c',
      'http.followRedirects=false',
      ...args,
    ],
    {
      cwd,
      windowsHide: true,
      shell: false,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: network ? 300_000 : 60_000,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CEILING_DIRECTORIES: dirname(cwd),
        GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: network ? 'https' : 'none',
      },
    },
  )
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'Git failed in ' + cwd)
  return result.stdout
}

function directory(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && !stat.isDirectory()) throw new Error('Expected a directory without symlinks: ' + path)
  return !!stat
}

function check({ name, sha, url, path }) {
  if (!directory(join(path, '.git'))) throw new Error('Expected a standalone Git checkout: ' + path)
  // Local filters can run commands during status. Disallow configuration
  // indirection and redirected worktrees before inspecting the working tree.
  const keys = git(path, ['config', '--local', '--no-includes', '--name-only', '--null', '--list']).split(
    '\0',
  )
  if (
    keys.some((key) =>
      /^(?:filter\.|include(?:if)?\.|url\.|submodule\.|core\.worktree$|extensions\.worktreeConfig$)/i.test(
        key,
      ),
    )
  )
    throw new Error(name + ' has custom Git settings. Use a fresh checkout directory.')
  const origin = git(path, ['config', '--local', '--no-includes', '--null', '--get-all', 'remote.origin.url'])
  if (origin !== url + '\0') throw new Error(name + ' expected origin ' + url)
  const revision = git(path, ['rev-parse', '--verify', 'HEAD^{commit}']).trim()
  if (revision !== sha) throw new Error(name + ' expected ' + sha + ', found ' + revision)
  const status = git(path, [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ])
  if (status) throw new Error(name + ' has local changes. Preserve them and use a clean checkout.')
  console.log('verified', name, sha, url)
}

function main() {
  const { values, positionals } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      check: { type: 'boolean' },
      fetch: { type: 'boolean' },
    },
    allowPositionals: true,
  })
  if (values.help) return console.log(help)
  if (values.check && values.fetch) throw new Error('Choose either --check or --fetch.')
  const [folder = '../field', ...subset] = positionals
  const root = resolve(folder)
  const names = subset.length ? new Set(subset) : projects.keys()
  const plan = Array.from(names, (name) => {
    const pin = projects.get(name)
    if (!pin) throw new Error('Unknown checkout name: ' + name)
    return { ...pin, path: join(root, name) }
  })
  console.log(values.fetch ? 'Setup' : values.check ? 'Offline check' : 'Dry run', root)
  const exists = directory(root)
  const missing = []
  for (const project of plan) {
    if (exists && directory(project.path)) check(project)
    else {
      missing.push(project)
      console.log('missing', project.name, project.sha, project.url)
    }
  }
  if (!missing.length) return
  if (values.check) throw new Error(missing.length + ' missing checkout(s).')
  if (!values.fetch) return console.log('Use --fetch to clone the missing projects.')

  if (!exists) mkdirSync(root, { recursive: true })
  for (const project of missing) {
    // Claim a new directory exclusively. Git also refuses nonempty targets.
    mkdirSync(project.path)
    // Match the Windows pilot's line endings and symlink placeholders.
    try {
      git(
        project.path,
        [
          'clone',
          '--quiet',
          '--template=',
          '--no-recurse-submodules',
          '--no-tags',
          '--depth=1',
          '--revision=' + project.sha,
          '--config=core.autocrlf=true',
          '--config=core.symlinks=false',
          '--',
          project.url,
          '.',
        ],
        true,
      )
    } catch (error) {
      throw new Error(
        `Clone failed in ${project.path}. Inspect the new directory before retrying. ${error.message}`,
      )
    }
    check(project)
  }
}

try {
  main()
} catch (error) {
  console.error('field-setup:', error.message)
  process.exitCode = 1
}
