import { hash } from 'node:crypto'
import { Script } from 'node:vm'
import { expect, it } from 'vitest'
import { analyzeDependencies, dependencyImpact } from '../src/deps/index.js'
import { sourceFile } from '../src/discover.js'
import { fingerprint, normalize, select } from '../src/edits.js'
import { summarize, type Analysis } from '../src/engine.js'
import { depsPage } from '../src/explorer/deps.js'
import type { Project } from '../src/model.js'

function example(extra: Record<string, string> = {}): Analysis {
  const owner = { dependencies: { old: '1', used: '1', other: '1', manual: '1' } }
  const row = { version: '1.0.0' }
  const lock = {
    lockfileVersion: 3,
    packages: {
      '': owner,
      'node_modules/old': { ...row, dependencies: { nested: '1' } },
      'node_modules/old/node_modules/nested': { ...row, dependencies: { old: '1' } },
      'node_modules/used': row,
      'node_modules/other': row,
      'node_modules/manual': { ...row, bin: { command: 'cli.js' } },
    },
  }
  const project: Project = {
    root: '/secret/checkout',
    readBinary: async () => Buffer.alloc(0),
    warnings: [],
    files: Object.entries({
      'index.js': "import 'used'; const privateSource = 100",
      'package.json': JSON.stringify({ private: true, ...owner }),
      'package-lock.json': JSON.stringify(lock),
      ...extra,
    }).map(([path, value]) => sourceFile({ path, protected: false }, Buffer.from(value))),
  }
  const findings = normalize(project, analyzeDependencies(project))
  return {
    project,
    findings,
    options: { deps: true },
    summary: summarize(project, findings),
    elapsedMs: 0,
    cached: false,
    fingerprint: fingerprint(project),
  }
}

function payload(page: string) {
  return JSON.parse(page.match(/id="payload">([\s\S]*?)<\/script>/)![1])
}

it('distinguishes workspace versions and maps each declaration to its own install', async () => {
  const owner = { workspaces: ['apps/*'], dependencies: { used: '1', stale: '1' } }
  const child = { name: 'child', dependencies: { stale: '2' } }
  const lock = {
    lockfileVersion: 3,
    packages: {
      '': owner,
      'apps/demo': child,
      'node_modules/child': { link: true, resolved: 'apps/demo' },
      'node_modules/used': { version: '1.0.0' },
      'node_modules/stale': { version: '1.0.0' },
      'apps/demo/node_modules/stale': { version: '2.0.0' },
    },
  }
  const analysis = example({
    'package.json': JSON.stringify({ private: true, ...owner }),
    'apps/demo/package.json': JSON.stringify({ private: true, ...child }),
    'apps/demo/index.js': "import 'used'",
    'package-lock.json': JSON.stringify(lock),
  })
  const impact = await dependencyImpact(analysis.project, select(analysis.findings))
  const data = payload(depsPage('Workspace', analysis, impact))
  expect(data.direct).toBe(2)
  const mapped = new Map<string, string>()
  for (const group of data.groups)
    for (const declaration of group.declarations)
      mapped.set(declaration.manifest, data.packages[declaration.install].version)
  expect([...mapped].sort()).toEqual([
    ['apps/demo/package.json', '2.0.0'],
    ['package.json', '1.0.0'],
  ])
})

it('reports only selected groups and traces a cyclic nested install to its declaration', async () => {
  const analysis = example()
  const finding = analysis.findings.find((f) => f.name === 'old')!
  const impact = await dependencyImpact(analysis.project, select(analysis.findings, [finding.id]))
  expect(impact.packages).toHaveLength(2)
  impact.packages[0].installedBytes = 3072
  impact.measuredBytes = 3072
  impact.unmeasured = 1
  const page = depsPage('Demo', analysis, impact)
  const data = payload(page)
  expect(data.groups).toMatchObject([
    {
      id: finding.id,
      bytes: finding.bytes,
      paths: 2,
      declarations: [{ name: 'old', manifest: 'package.json' }],
    },
  ])
  expect(data.packages).toMatchObject([
    { name: 'old', group: 0, direct: true, bytes: 3072, parent: -1 },
    { name: 'nested', group: 0, direct: false, bytes: null, parent: 0 },
  ])
  expect(data.review).toMatchObject([{ name: 'manual' }])
  expect(page).not.toContain('node_modules/other')
  expect(page).toContain('1 direct · 1 transitive')
  expect(page).toContain('3.0 KiB')
  expect(page).toContain('1 of 2 paths measured')
  expect(page).toContain('The installed total is unknown')
})

it('isolates package data from markup and keeps raw paths, source, edits and warnings private', async () => {
  const analysis = example()
  const impact = await dependencyImpact(analysis.project, select(analysis.findings))
  const attack = '</script><script>window.unwanted=true</script>\u2028'
  analysis.project.warnings.push('/secret/private-source.js ' + attack)
  impact.packages[0].version = attack
  analysis.findings.forEach((f) => f.evidence.push('/secret/checkout ' + attack))
  const page = depsPage('C:\\private\\Demo & <sample>', analysis, impact)
  expect(page).toContain('Demo &amp; &lt;sample&gt;')
  expect(page).not.toMatch(/secret|private|unwanted|<script[^>]+src=|<link |"edits"|innerHTML|unsafe-inline/i)
  expect(page).toContain("default-src 'none'")
  for (const tag of ['style', 'script']) {
    const body = page.match(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>'))![1]
    expect(page).toContain(tag + "-src 'sha256-" + hash('sha256', body, 'base64') + "'")
    if (tag === 'script') expect(() => new Script(body)).not.toThrow()
  }
  expect(payload(page).packages[0].version).toBe('')
})

it('distinguishes an entirely unmeasured installation from no selection', async () => {
  const analysis = example()
  const impact = await dependencyImpact(analysis.project, select(analysis.findings))
  const page = depsPage('Demo', analysis, impact)
  expect(page).toContain('0 of 3 paths measured')
  expect(page).toContain('<strong>Unknown</strong>')
  const empty = depsPage('Demo', analysis, await dependencyImpact(analysis.project, []))
  expect(empty).toContain('No lock-backed npm removals selected')
  expect(payload(empty).packages).toEqual([])
  expect(payload(empty).groups).toEqual([])
})

it('pages large reports and follows the selected package back to its direct parent', async () => {
  const analysis = example()
  const impact = await dependencyImpact(analysis.project, select(analysis.findings))
  const page = depsPage('Demo', analysis, impact)
  const data = payload(page)
  for (let i = 0; i < 1000; i++) data.packages.push({ ...data.packages[1], name: 'child-' + i, bytes: 1 })
  data.measuredBytes = 1000

  // Run the exported viewer with a small, event-driven document stand-in.
  class Element {
    children: Element[] = []
    listeners: Record<string, () => void> = {}
    attributes: Record<string, string> = {}
    className = ''
    dataset = {}
    value = ''
    textContent = ''
    append(...items: Element[]) {
      this.children.push(...items)
    }
    replaceChildren(...items: Element[]) {
      this.children = items
    }
    setAttribute(key: string, value: string) {
      this.attributes[key] = value
    }
    addEventListener(key: string, fn: () => void) {
      this.listeners[key] = fn
    }
    querySelector() {
      return this.children.find((x) => x.attributes['aria-current'] === 'true')
    }
    focus() {}
  }
  const elements: Record<string, Element> = {}
  const document = {
    getElementById: (id: string) => (elements[id] ??= new Element()),
    createElement: () => new Element(),
    addEventListener: () => {},
  }
  document.getElementById('payload').textContent = JSON.stringify(data)
  const viewer = new Script(page.match(/<script>([\s\S]*?)<\/script>/)![1])
  viewer.runInNewContext({ document, matchMedia: () => ({ matches: false }) })
  expect(elements.items.children).toHaveLength(8)
  elements.next.listeners.click()
  expect(elements.page.textContent).toBe('2 / 126')
  elements.query.value = 'child-999'
  elements.query.listeners.input()
  expect(elements.items.children).toHaveLength(1)
  const trail = elements.detail.children.find((x) => x.className === 'trail')!
  trail.children[0].listeners.click()
  expect(elements.query.value).toBe('')
  expect(elements.detail.children[1].textContent).toBe('old')
  expect(elements.items.children.length).toBeLessThanOrEqual(8)
})
