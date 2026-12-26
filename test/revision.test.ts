import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { palette } from '../src/display.js'
import { digest } from '../src/edits.js'
import { scan } from '../src/engine.js'
import { formatSince, since } from '../src/revision.js'

// Each test owns a new repository. Ignore user configuration, inherited
// repository pointers, templates, hooks and line-ending preferences.
function fixture(files: Record<string, string | Buffer> = {}, hash = 'sha1') {
  const root = mkdtempSync(join(tmpdir(), 'shrink & revision '))
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }))
  function write(path: string, data: string | Buffer) {
    const full = join(root, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, data)
  }
  function git(args: string[], input?: string | Buffer) {
    return execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.autocrlf=false',
        '-c',
        'gc.auto=0',
        ...args,
      ],
      {
        windowsHide: true,
        cwd: root,
        input,
        encoding: 'utf8',
        timeout: 15000,
        stdio: 'pipe',
        env: {
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_ALLOW_PROTOCOL: '',
        },
      },
    ).trim()
  }
  function commit() {
    git(['add', '-f', '--', '.'])
    git(['commit', '--allow-empty', '-qm', 'Fixture'])
    return git(['rev-parse', 'HEAD'])
  }
  function tree(entries: string[]) {
    const oid = git(['mktree', '--missing', '-z'], entries.join('\0') + '\0')
    return git(['commit-tree', oid, '-m', 'Fixture'])
  }
  function state() {
    return readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => [join(f.parentPath, f.name), digest(readFileSync(join(f.parentPath, f.name)))])
      .sort()
  }
  git(['init', '-q', '--template=', '--object-format=' + hash, '-b', 'main'])
  for (const [path, data] of Object.entries(files)) write(path, data)
  return { root, write, git, commit, state, tree }
}

test('rescans complete trees including unchanged targets, protected consumers and untracked files without writes', async () => {
  const { root, write, commit, state, git } = fixture({
    'index.html': '<p>private source text</p>',
    'tests/usage.html': '<img src="orchard.png">',
    'orchard.png': Buffer.of(1, 0, 1),
    'berry.png': Buffer.of(2, 0, 2),
    'stable.svg': '<svg/>\n',
    'art/move.png': Buffer.of(3, 0, 3),
    'replace.png': Buffer.of(4, 0, 4),
    '.env.local': 'sensitive orchard.png',
    '.gitattributes': 'tests export-ignore\n',
  })
  const head = commit()
  write('tests/usage.html', '<p>no consumers</p>')
  git(['add', 'tests/usage.html'])
  write('preview.md', '![photo](berry.png)')
  write('stable.svg', '<svg/>\r\n')
  write('replace.png', Buffer.of(6, 0, 6))
  renameSync(join(root, 'art/move.png'), join(root, 'new.png'))
  const options = { only: ['asset'] as ['asset'], exclude: ['preview.md'] }
  const current = await scan(root, options)
  const prior = state()
  vi.stubEnv('GIT_DIR', join(root, 'does-not-exist'))
  vi.stubEnv('GIT_TRACE', join(root, 'trace.txt'))
  vi.stubEnv('GIT_CONFIG_COUNT', '1')
  let result
  try {
    result = await since(root, undefined, options)
  } finally {
    vi.unstubAllEnvs()
  }
  expect(state()).toEqual(prior)
  expect(result).toMatchObject({
    ref: 'HEAD',
    commit: head,
    before: { count: 4, summary: { files: 8 }, warnings: [] },
    after: { count: 4, summary: current.summary, fingerprint: current.fingerprint, warnings: [] },
    unchanged: 1,
    warnings: [],
    added: [
      { path: 'orchard.png', risk: 'safe', id: current.findings.find((f) => f.path === 'orchard.png')!.id },
    ],
    resolved: [{ path: 'berry.png' }],
    changed: [
      { before: { path: 'art/move.png' }, after: { path: 'new.png' } },
      { before: { path: 'replace.png' }, after: { path: 'replace.png' } },
    ],
    byKind: [{ kind: 'asset', added: 1, resolved: 1, changed: 2, unchanged: 1 }],
  })
  expect(JSON.stringify(result)).not.toMatch(/sensitive|private source|\.env|edits|replacement|<svg/)
  const human = formatSince(result, palette(false))
  expect(human).toContain(head.slice(0, 12))
  expect(human).toContain('1 new · 2 changed · 1 resolved · 1 unchanged')
  expect(human).toContain('art/move.png:1 → new.png:1')
  expect(formatSince(result, palette(false), 1)).toContain('+3 more')
})

test('matches moved code across line shifts, distinguishes rewritten bodies and resolves an ancestor', async () => {
  const first = 'function keep() { return "private one" }\n'
  const second = 'function change() { return "private two" }\n'
  const { root, commit, write } = fixture({ 'index.ts': 'export {}\n' + first + second })
  const previous = commit()
  write(
    'index.ts',
    ('// 🍏\nexport {}\n' + first + second.replace('two', 'new') + 'function added() {}\n').replace(
      /\n/g,
      '\r\n',
    ),
  )
  commit()
  const result = await since(root, 'HEAD~1', { only: ['code'] })
  expect(result).toMatchObject({
    commit: previous,
    unchanged: 1,
    changed: [{ before: { name: 'change', line: 3 }, after: { name: 'change', line: 4 } }],
    added: [{ name: 'added' }],
    resolved: [],
  })
  expect(JSON.stringify(result)).not.toMatch(/private (one|two|new)|edits/)
})

test('uses each tree’s own nested ignores and reports drift even for an ignore file that omits itself', async () => {
  const { root, commit, write, git } = fixture({
    'page.html': '<p/>',
    'art/.gitignore': '.gitignore\nstart.svg\n',
    'art/start.svg': '<svg>first</svg>',
    'art/end.svg': '<svg>last</svg>',
    'art/.shrinkignore': 'protected.svg\n',
    'art/protected.svg': '<svg>protected</svg>',
    'art/keep.svg': '<svg>keep</svg>',
  })
  commit()
  git(['tag', 'v1.0'])
  write('art/.gitignore', '.gitignore\nend.svg\n')
  const result = await since(root, 'v1.0', { only: ['asset'] })
  expect(result).toMatchObject({
    before: { summary: { files: 5, protected: 2 } },
    after: { summary: { files: 5, protected: 2 } },
    added: [{ path: 'art/start.svg' }],
    resolved: [{ path: 'art/end.svg' }],
    changed: [],
    unchanged: 1,
    warnings: [expect.stringMatching(/ignore rules differ/i)],
  })
  expect(formatSince(result, palette(false))).toContain('change in scope')
})

test('reports changed risk, avoids guessing between identical moves and accepts SHA-256 repositories', async () => {
  const { root, commit, write } = fixture(
    {
      'index.js': 'export const ready=true',
      'alpha.png': Buffer.of(1, 0),
      'beta.png': Buffer.of(1, 0),
      'stable.png': Buffer.of(2, 0),
    },
    'sha256',
  )
  const head = commit()
  expect(head).toHaveLength(64)
  renameSync(join(root, 'alpha.png'), join(root, 'gamma.png'))
  renameSync(join(root, 'beta.png'), join(root, 'delta.png'))
  write('index.js', 'fetch(resolvePath())')
  const result = await since(root, 'main', { only: ['asset', 'duplicate'] })
  expect(result).toMatchObject({
    commit: head,
    changed: [
      { before: { path: 'stable.png', risk: 'safe' }, after: { path: 'stable.png', risk: 'review' } },
    ],
    byKind: [
      { kind: 'asset', added: 1, resolved: 1, changed: 1, unchanged: 0 },
      { kind: 'duplicate', added: 1, resolved: 1, changed: 0, unchanged: 0 },
    ],
  })
})

test('reads binary frames across buffers, empty blobs and repeated object IDs', async () => {
  const files: Record<string, Buffer | string> = {
    'index.html': '<p/>',
    'large.bin': Buffer.alloc(131_077, 0),
    empty: '',
    'caps/日本語.svg': '<svg/>\n',
    'src/ignored.ts': '// @generated\nexport const unused=42\n',
    'assets/example.key': 'placeholder',
    'dist/skip.ts': 'export const ignored=0',
    'a/.shrinkignore': 'file.txt\n',
    'a/file.txt': 'do not edit',
  }
  for (let i = 0; i < 7; i++) files['copies/' + i + '.txt'] = 'sample\n'
  const { root, commit } = fixture(files)
  const hash = commit()
  const result = await since(root, hash, { only: ['asset'] })
  expect(result.before).toEqual(result.after)
  expect(result.before.summary).toMatchObject({ files: 14, protected: 3 })
  expect(result).toMatchObject({ unchanged: 1, added: [], resolved: [], changed: [] })
})

test('reads no link targets, gitlinks, ignored blobs or secret names, and fails on a missing selected blob', async () => {
  const { root, tree, git, state } = fixture()
  const missing = 'b'.repeat(40)
  const oid = git(['hash-object', '-w', '--stdin'], 'ignored.txt\n')
  const revision = tree([
    '100644 blob ' + oid + '\t.gitignore',
    '100644 blob ' + missing + '\tignored.txt',
    '100644 blob ' + missing + '\t.env.production',
    '120000 blob ' + missing + '\tborrowed.js',
    '160000 commit ' + missing + '\tchild',
    ...Array.from({ length: 257 }, (_, i) => '100644 blob ' + oid + '\t' + i + '.txt'),
  ])
  const incomplete = tree(['100644 blob ' + missing + '\trequested.txt'])
  const prior = state()
  const result = await since(root, revision, { only: ['asset'] })
  expect(result.before.summary.files).toBe(258)
  expect(result.before.warnings).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/nested repository/),
      expect.stringMatching(/symbolic link/),
    ]),
  )
  await expect(since(root, incomplete)).rejects.toThrow(/Git blobs/)
  expect(state()).toEqual(prior)
})

test('rejects portable-name collisions and unsafe platform names without materializing the tree', async () => {
  const { root, tree, git } = fixture()
  const oid = git(['hash-object', '-w', '--stdin'], 'sandbox')
  for (const names of [['foo', 'FOO'], ['é', 'e\u0301'], ['COM1.txt'], ['D:stream'], ['a\\b'], ['git~1']]) {
    const revision = tree(names.map((name) => '100644 blob ' + oid + '\t' + name))
    await expect(since(root, revision)).rejects.toThrow(/unsafe/i)
  }
  expect(readdirSync(root)).toEqual(['.git'])
})

test('rejects an oversized historical ignore file before buffering all its bytes', async () => {
  const { root, tree, git } = fixture()
  const oid = git(['hash-object', '-w', '--stdin'], Buffer.alloc(2 * 1024 * 1024 + 1, 97))
  const revision = tree(['100644 blob ' + oid + '\t.gitignore'])
  await expect(since(root, revision)).rejects.toThrow(/2\.0 MiB/)
  expect(readdirSync(root)).toEqual(['.git'])
})

test('requires a proper repository root and a safe local commit', async () => {
  const { root, write, commit, git } = fixture({ 'nested/file.txt': 'fixture' })
  commit()
  for (const ref of [
    '',
    '--help',
    '-n',
    'HEAD:config',
    'main..HEAD',
    'main/...',
    '../HEAD',
    'a//b',
    'HEAD@{1}',
    'main^{}',
    'HEAD;echo',
    'HEAD\n',
    'a|b',
    'name\\file',
    'a.lock',
    'HEAD~999999999',
  ])
    await expect(since(root, ref)).rejects.toThrow(/local branch/)
  await expect(since(root, 'absent')).rejects.toThrow(/commit available locally/)
  const blob = git(['rev-parse', 'HEAD:nested/file.txt'])
  await expect(since(root, blob)).rejects.toThrow(/commit available locally/)
  await expect(since(join(root, 'nested'))).rejects.toThrow(/repository root/)
  write('nested/.git', 'gitdir: ../.git\n')
  await expect(since(join(root, 'nested'))).rejects.toThrow(/repository root/)
  await expect(since(root, 'HEAD', { cache: true })).rejects.toThrow(/fresh scans/)
  await expect(since(root, 'HEAD', { signal: AbortSignal.abort() })).rejects.toMatchObject({
    name: 'AbortError',
  })
})
