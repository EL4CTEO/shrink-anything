// Produce a single offline, auditable comparison from the checked-in evidence.
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { wordmark } from '../dist/html.js'
import { VERSION } from '../dist/engine.js'

const data = (name) =>
  JSON.parse(readFileSync(new URL('../docs/evidence/' + name + '.json', import.meta.url), 'utf8'))
const repo = (name, rev) => 'https://github.com/' + name + '/tree/' + rev
const npm = (name, version) => 'https://www.npmjs.com/package/' + name + '/v/' + version
const metrics = (before, after) => [
  ['Raw output', before.bytes, after.bytes],
  ['Gzip · level 6', before.gzipBytes, after.gzipBytes],
]
const all = []
const scopes = ['Builds', 'Installs', 'Downloads', 'Assets', 'Scan time', 'Source']
function add(group, title, type, scope, measures, checks, url, revision, source) {
  assert.ok(new URL(url).protocol === 'https:')
  for (const [, a, b] of measures) assert.ok(a > 0 && b >= 0 && [a, b].every(Number.isFinite))
  all.push({ group: scopes[group], title, type, scope, measures, checks, url, revision, source })
}
for (const [file, title, description] of [
  [
    'capacitor',
    'Capacitor Stripe',
    'Demo server · complete Cloudflare Worker. Wrangler built a local dry run. Nothing was deployed.',
  ],
  [
    'git-town',
    'Git Town Action',
    'Production GitHub Action · complete Node 24 entry built with esbuild. No live GitHub event was sent.',
  ],
]) {
  const r = data(file)
  assert.equal(r.status, 'verified')
  assert.deepEqual(r.measurement, r.confirmation.measurement)
  assert.deepEqual(r.measurement, r.verification.measurement)
  const checks = [r.verification, r.confirmation].flatMap((v) => [
    v.baseline,
    v.trials.find((t) => t.check.ok)?.check,
  ])
  assert.ok(checks.every((c) => c.ok && c.tests === checks[0].tests))
  add(
    0,
    title,
    'Verified',
    description,
    metrics(r.measurement.before, r.measurement.after),
    [
      checks[0].tests +
        ' tests passed on each of four builds. ' +
        (file === 'capacitor' ? 'Type checks and lint also passed.' : 'Type checks also passed.'),
      'Both original outputs matched each other by hash. Both edited outputs also matched.',
      r.changedFiles + ' files changed. The Zod import edits added ' + r.sourceDeltaBytes + ' source bytes.',
    ],
    repo(r.project, r.commit),
    r.commit.slice(0, 10),
    file,
  )
}
for (const r of data('bundle').reports) {
  const menu = r.project === 'menu',
    self = r.project === 'shrink'
  const title = menu ? 'Lucide menu' : self ? 'Shrink transactions' : '@ai-sdk/' + r.project
  const url = menu
    ? repo('Brian290103/saitah-website-laravel', r.version)
    : self
      ? repo('EL4CTEO/shrink-anything', r.version)
      : npm(title, r.version)
  const desc = menu
    ? 'One menu data module · React external. Other application code was outside the measured entry.'
    : self
      ? 'The transaction module from Shrink 1.0.0. The distributed CLI is unbundled.'
      : 'Full package entry · minified ESM. One separate validation module was checked with six inputs.'
  const tested = menu
    ? 'Rendered all five icons to identical SVG markup.'
    : self
      ? 'Checked history, commit, undo, conflict handling and restored bytes.'
      : 'Compared valid, invalid and boundary inputs. No provider API requests or upstream suite.'
  assert.equal(r.before.signature, r.trial.signature)
  const ok = r.status === 'verified'
  if (ok) assert.equal(r.before.bytes - r.trial.bytes, r.rawVerified)
  add(
    0,
    title,
    ok ? 'Targeted checks' : 'Rejected',
    desc,
    metrics(r.before, r.trial),
    [
      tested,
      ok
        ? 'Both before and after builds repeated. A Git patch passed its application check.'
        : 'Gzip grew by ' + (r.trial.gzipBytes - r.before.gzipBytes) + ' bytes, so no patch qualified.',
      'esbuild ' + r.before.esbuild + ' · ' + r.before.inputs + ' → ' + r.trial.inputs + ' input modules.',
    ],
    url,
    r.version.slice(0, 10),
    'bundle',
  )
}
for (const r of data('deps').cases.toSorted((a, b) => b.measuredBytes - a.measuredBytes)) {
  const weather = r.name === 'weatherapp'
  assert.equal(r.before.bytes - r.after.bytes, r.measuredBytes)
  assert.ok(r.identicalRetainedPackages && r.matchedRemovalPaths)
  add(
    1,
    { gpt3: 'GPT-3 landing page', weatherapp: 'React Weather App', 'react-quiz': 'React Quiz' }[r.name],
    'Clean installs',
    'Regular files in installed packages. Disk allocation, downloads, caches and deployment size are separate measures.',
    [
      ['Installed bytes', r.before.bytes, r.after.bytes],
      ['Regular files', r.before.files, r.after.files, 'files'],
    ],
    [
      r.declarations +
        ' direct declarations removed from the manifest and lock. ' +
        r.removedPackages +
        ' package paths disappeared.',
      'Clean npm installs with lifecycle scripts disabled. The contents of retained packages matched by SHA-256.',
      weather
        ? 'Four Vite builds produced identical files. Bundle savings were zero. No browser tests ran.'
        : 'No application builds or test suites ran.',
    ],
    r.source,
    r.source.split('/').at(-1).slice(0, 10),
    'deps',
  )
}
for (const r of data('pack').packages) {
  add(
    2,
    r.name + ' ' + r.version,
    'Repacked',
    'Actual npm tarballs from a pinned, installed package. Optional exclusions were reviewed in isolated copies.',
    [
      ['Download · .tgz', r.before.gzipBytes, r.after.gzipBytes],
      ['Unpacked files', r.before.bytes, r.after.bytes],
    ],
    [
      'The original matched the registry integrity value. npm ran offline with scripts disabled.',
      r.saved.files +
        ' files omitted from the package. Retained payload files matched, with the expected packaging rule change.',
      'Targeted ESM and CommonJS consumer checks passed. The published package was untouched.',
    ],
    npm(r.name, r.version),
    r.version,
    'pack',
  )
}
const assets = data('assets')
const verifiedAssets = data('asset-verify').projects
const projects = [...assets.field, ...assets.extra]
for (const row of projects.toSorted((a, b) => b.savedBytes - a.savedBytes)) {
  const { png, json } = row
  const checked = verifiedAssets.find((p) => p.project === row.project && p.revision === row.revision)
  if (checked) {
    assert.equal(checked.beforeTree, checked.restoredTree)
    assert.equal(checked.before.contentDigest, checked.after.contentDigest)
    assert.equal(checked.savedBytes, row.savedBytes)
    assert.equal(checked.accepted, png.changed + json.changed)
    add(
      3,
      row.project,
      'Cut and restored',
      'Only the changed files in a private copy. Sizes cover source assets, before any network compression.',
      [['Changed assets', checked.before.bytes, checked.after.bytes]],
      [
        checked.png + ' PNGs and ' + checked.json + ' JSON files changed. No upstream application code ran.',
        'Checks passed before and after each trial. Image pixels and metadata or JSON token sequences matched.',
        'Undo restored all ' +
          checked.copiedFiles.toLocaleString('en-US') +
          ' files in the copy, verified by hash.',
      ],
      repo(row.project, row.revision),
      row.revision.slice(0, 10),
      'asset-verify',
    )
    continue
  }
  const measures = []
  if (png.beforeBytes)
    measures.push(['Eligible PNG corpus', png.beforeBytes, png.beforeBytes - png.savedBytes])
  if (json.changedInputBytes)
    measures.push(['Changed JSON files', json.changedInputBytes, json.changedInputBytes - json.savedBytes])
  if (!measures.length) continue
  if (measures.length === 2) {
    const original = png.beforeBytes + json.changedInputBytes
    measures.unshift(['Compared assets', original, original - row.savedBytes])
  }
  add(
    3,
    row.project,
    row.savedBytes ? 'Preview' : 'Unchanged',
    'In-memory replacements for eligible PNGs and compacted JSON data. This metric includes all eligible PNGs and only changed JSON inputs.',
    measures,
    [
      png.changed + ' PNGs and ' + json.changed + ' data files changed.',
      'Changed images passed independent pixel and metadata checks. JSON token sequences matched.',
      'Static preview only. No project tests or download measurements were performed on these changes.',
    ],
    repo(row.project, row.revision),
    row.revision.slice(0, 10),
    'assets',
  )
}
const median = (list) => {
  const xs = list.toSorted((x, y) => x - y),
    i = Math.floor(xs.length / 2)
  return xs.length % 2 ? xs[i] : (xs[i - 1] + xs[i]) / 2
}
for (const w of data('semantic').workloads) {
  const left = w.before.cold,
    right = w.after.cold
  const m = (key) => [median(left.map((r) => r[key])), median(right.map((r) => r[key]))]
  add(
    4,
    w.project,
    'Paired timing',
    'Cold code-only scan in the 1.0 host. Only the semantic analyzer changed. Six runs per variant on the same machine.',
    [
      ['Median scan', ...m('elapsedMs'), 'ms'],
      ['Median JS/TS stage', ...m('semanticMs'), 'ms'],
    ],
    [
      w.files +
        ' files scanned. The new implementation was faster in ' +
        right.filter((r, i) => r.elapsedMs < left[i].elapsedMs).length +
        ' of ' +
        left.length +
        ' pairs.',
      'Identical eligible edits, protected paths and warnings.' +
        (w.removedReview.length || w.addedReview.length ? ' Review items changed.' : ''),
      'Node 26.15.1 · Windows x64 · variable load. These measurements do not cover the full scan.',
    ],
    repo(w.project, w.revision),
    w.revision.slice(0, 10),
    'semantic',
  )
}
const f = data('fast-v5')
assert.equal(f.verdict, 'verified')
add(
  4,
  'Vue · Fast Anything V5',
  'Paired timing',
  'Isolated benchmark of file discovery and the JS/TS semantic analyzer. Both variants run in fresh Node processes.',
  [
    ['Command median', f.seconds.before * 1000, f.seconds.after * 1000, 'ms'],
    ['Peak memory', f.memory.before, f.memory.after],
  ],
  [
    'Nine faster pairs out of nine. Exact stdout with the same project, warnings and findings digests.',
    'A separate input and output check passed. Only the single bundled analyzer module differed.',
    'The tool classified this trial as verified. It measured a dedicated workload, not an entire CLI session.',
  ],
  repo(f.project, f.commit),
  f.commit.slice(0, 10),
  'fast-v5',
)

for (const [file, title] of [
  ['express', 'Express'],
  ['nano-id', 'Nano ID'],
]) {
  const r = data(file)
  const trial = r.trials[0].check
  assert.ok(r.baseline.ok && trial.ok && r.baseline.tests === trial.tests)
  assert.equal(r.beforeBytes - r.afterBytes, r.bytes)
  add(
    5,
    title,
    'Tests passed',
    file === 'express'
      ? 'Object shorthand in the application and four examples. Only the five changed files are measured.'
      : 'One expression-bodied arrow function in index.js. Only the changed file is measured.',
    [['Changed source', r.beforeBytes, r.afterBytes]],
    [
      r.baseline.tests.toLocaleString('en-US') + ' tests passed on the original and the edited copy.',
      file === 'express'
        ? 'The first trial timed out. Both runs passed with the same 15-second Mocha timeout.'
        : 'Ran the upstream Node test suite in isolated copies.',
      'Source only. No package or build savings measured.',
    ],
    repo(r.project, r.commit),
    r.commit.slice(0, 10),
    file,
  )
}
const py = data('python-unseeded').runtime
assert.equal(py.beforeSHA256, py.restoredSHA256)
assert.equal(py.baseline.passed, py.trial.passed)
add(
  5,
  'more-itertools',
  'Cut and restored',
  'Python control flow in more_itertools/more.py. Only the changed module is measured.',
  [['Module source', py.beforeBytes, py.afterBytes]],
  [
    py.baseline.passed + ' passing tests and ' + py.baseline.skipped + ' skips in each run.',
    'Ran unittest discovery on the original and the edited copy.',
    'Undo restored the original SHA-256 digest.',
  ],
  repo(py.project, py.revision),
  py.revision.slice(0, 10),
  'python-unseeded',
)
const go = data('go')
assert.equal(go.verify.baseline.passes, go.verify.trials[0].passes)
add(
  5,
  'go-cmp',
  'Cut and restored',
  'Two Go declaration edits in a private checkout. The measured total includes unchanged files.',
  [['Checkout', go.privateCopy.bytesBefore, go.privateCopy.bytesAfter]],
  [
    go.verify.baseline.passes + ' passing records including Go subtests on each side.',
    'An additional targeted test with the cmp_debug build tag also passed.',
    'Undo restored the original tree. No binary size was measured.',
  ],
  go.repository + '/tree/' + go.revision,
  go.revision.slice(0, 10),
  'go',
)

function render() {
  const $ = (id) => document.getElementById(id)
  const rows = JSON.parse($('data').textContent)
  const groups = [...new Set(rows.map((r) => r.group))]
  const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 })
  const text = (tag, content, cls) => {
    const node = document.createElement(tag)
    node.textContent = content
    if (cls) node.className = cls
    return node
  }
  const action = (title, fn) => {
    const btn = text('button', title)
    btn.type = 'button'
    btn.addEventListener('click', fn)
    return btn
  }
  const pct = (a, b) => {
    const n = ((Math.abs(a - b) * 100) / a).toFixed(1)
    if (n === '0.0' && a !== b) return '<0.1%'
    if (n === '100.0' && a > b && b > 0) return '>99.9%'
    return n + '%'
  }
  const delta = (a, b) => (a === b ? '0%' : (a > b ? '−' : '+') + pct(a, b))
  const bars = (item) => {
    const [title, a, b, unit = 'B'] = item
    const box = text('section', '', 'measure')
    const summary = text('div', '', 'row')
    summary.append(text('h3', title), text('b', delta(a, b), a < b ? 'negative' : 'positive'))
    box.append(summary)
    for (const [label, value] of [
      ['Before', a],
      ['After', b],
    ]) {
      const line = text('div', '', 'track')
      const meter = document.createElement('meter')
      meter.min = 0
      meter.max = Math.max(a, b)
      meter.value = value
      meter.setAttribute('aria-label', label + ' ' + title)
      line.append(text('span', label), meter, text('strong', number.format(value) + ' ' + unit))
      box.append(line)
    }
    return box
  }
  const list = $('list')
  const tabs = $('tabs')
  let selected = 0
  function select(index) {
    const entry = rows[index]
    const group = entry.group
    const keep = rows[selected]?.group === group
    selected = index
    for (const button of tabs.children)
      button.setAttribute('aria-pressed', String(button.dataset.name === group))
    if (!keep || !list.children.length) {
      list.replaceChildren()
      for (const row of rows.filter((r) => r.group === group)) {
        const key = rows.indexOf(row)
        const button = action('', () => select(key))
        button.dataset.key = String(key)
        const [, a, b] = row.measures[0]
        const warning = row.type === 'Rejected'
        button.append(
          text('span', row.title),
          text(
            'em',
            warning ? 'Rejected' : group === 'Source' ? '−' + (a - b) + ' B' : delta(a, b),
            warning ? 'negative' : '',
          ),
        )
        list.append(button)
      }
    }
    for (const button of list.children)
      button.setAttribute('aria-pressed', String(button.dataset.key === String(index)))
    const [, a, b] = entry.measures[0]
    const rejected = entry.type === 'Rejected'
    const verdict = $('verdict')
    verdict.textContent = entry.type
    verdict.className = rejected ? 'negative' : 'positive'
    $('name').textContent = entry.title
    $('scope').textContent = entry.scope
    $('gain').textContent = rejected
      ? 'No patch'
      : a === b
        ? 'No change'
        : group === 'Source'
          ? a - b + ' B'
          : pct(a, b)
    $('gain').className = rejected ? 'negative' : 'positive'
    $('description').textContent = rejected
      ? 'The gzip limit failed'
      : a === b
        ? 'No reduction measured'
        : group === 'Scan time'
          ? 'less time'
          : group === 'Source'
            ? 'removed from source'
            : group === 'Assets' && entry.type === 'Preview'
              ? 'smaller in preview'
              : 'smaller'
    $('charts').replaceChildren(...entry.measures.map(bars))
    $('checks').replaceChildren(...entry.checks.map((c) => text('li', c)))
    $('link').href = entry.url
    $('link').textContent = 'Source · ' + entry.revision + ' ↗'
    $('code').textContent = 'docs/evidence/' + entry.source + '.json'
    $('spec').textContent = group
    $('counter').textContent =
      String([...list.children].findIndex((x) => x.dataset.key === String(index)) + 1).padStart(2, '0') +
      ' / ' +
      String(list.children.length).padStart(2, '0')
  }
  for (const group of groups) {
    const btn = action(group, () => select(rows.findIndex((r) => r.group === group)))
    btn.dataset.name = group
    btn.append(text('small', ' ' + rows.filter((r) => r.group === group).length))
    tabs.append(btn)
  }
  const step = (n) => {
    const ids = [...list.children].map((c) => Number(c.dataset.key))
    select(ids[(ids.indexOf(selected) + n + ids.length) % ids.length])
  }
  $('prev').addEventListener('click', () => step(-1))
  $('next').addEventListener('click', () => step(1))
  document.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault()
      step(e.key === 'ArrowRight' ? 1 : -1)
    }
  })
  select(0)
}

const css = `
:root{color-scheme:light dark;--bg:#f4f6f5;--paper:#fff;--line:#d7e1dc;--ink:#131f22;--green:#066743;--dim:#4c6161;--accent:#107955;--selected:#dbf8e9;--soft:#edf2f0;--faint:#a5b6b5;--bad:#9d4c13;--mono:Consolas,"Liberation Mono",monospace}
@media(prefers-color-scheme:dark){:root{--bg:#0d1214;--paper:#141c20;--line:#2c393f;--ink:#f4f9fa;--green:#52e6ab;--dim:#a1b4bc;--accent:#50d9a6;--selected:#163d34;--soft:#202a30;--faint:#6e828c;--bad:#fbb077}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.53 "Segoe UI",system-ui,sans-serif;font-variant-numeric:tabular-nums}button,a{font:inherit;color:inherit}button{border:none;background:none;cursor:pointer}button:focus-visible,a:focus-visible{outline:3px solid var(--green);outline-offset:3px}button:hover{background:var(--soft)}a{color:var(--green);text-underline-offset:4px}main{width:min(1190px,93%);margin:auto}header,.row,.end,.steps,footer,.brand{display:flex;align-items:center;justify-content:space-between;gap:12px}header{padding:27px 0 23px;border-bottom:1px solid var(--line)}.brand svg{width:218px;height:auto;display:block}.tag,code,.steps,header>span,.label,.eyebrow{font:12px/1.5 var(--mono);color:var(--dim)}.tag{padding:2px 8px;border:1px solid var(--line);border-radius:5px}.intro{position:relative;padding:28px 0}.intro h1,h2,h3,p{margin:0}.intro h1{font-size:clamp(34px,4vw,48px);line-height:1.13;letter-spacing:-.05em;font-weight:650}.intro p{margin:11px 0 0;color:var(--dim);font-size:16px;max-width:760px}.label,.eyebrow{letter-spacing:.105em;text-transform:uppercase;font-weight:bold}.positive{color:var(--green)}.negative{color:var(--bad)}#tabs{display:flex;flex-wrap:wrap;gap:7px;margin:0 0 18px}#tabs button{padding:9px 16px;border:1px solid var(--line);border-radius:8px;font-weight:600;font-size:14px}#tabs small{color:var(--dim);font:12px var(--mono);margin-left:7px}#tabs button[aria-pressed=true]{color:var(--green);background:var(--selected);border-color:var(--accent)}.grid{display:grid;grid-template-columns: minmax(265px,28%) minmax(0,1fr);gap:20px;align-items:start}.browser,article{background:var(--paper);border:1px solid var(--line);border-radius:15px;min-width:0}.browser{padding:15px 10px 10px}.browser .label{padding:1px 9px 13px}#list{display:grid;gap:3px}#list button{display:flex;align-items:center;text-align:left;justify-content:space-between;gap:12px;font-size:14px;min-height:48px;border-radius:7px;padding:8px 10px}#list span,h2,code{overflow-wrap:anywhere;min-width:0}#list em{font:12px var(--mono);white-space:nowrap}#list button[aria-pressed=true]{background:var(--selected);color:var(--green);font-weight:600}article{padding:23px 30px}.steps{font-size:13px;letter-spacing:.03em}.steps button{padding:2px 9px;border-radius:6px;border:1px solid var(--line);font-size:17px;color:var(--ink)}.hero{display:grid;grid-template-columns:minmax(0,1fr) max-content;gap:24px;padding:13px 0 21px;align-items:center}h2{font-size:clamp(24px,3vw,34px);line-height:1.18;letter-spacing:-.04em}#scope{max-width:530px;margin-top:8px;color:var(--dim)}#gain{font-size:clamp(37px,5vw,60px);font-weight:660;letter-spacing:-.055em;line-height:1.05}.number{text-align:right}#description{font-size:13px;color:var(--dim)}.measure{padding:15px 0 17px;border-top:1px solid var(--line)}h3{font-size:15px}.track{display:grid;grid-template-columns:55px minmax(0,1fr) 137px;font:14px/1.5 var(--mono);align-items:center;gap:8px;margin-top:8px;color:var(--dim)}.track strong{text-align:right;color:var(--ink);font-weight:500}meter{width:100%;height:13px;appearance:none;background:var(--soft);border:none;border-radius:3px;overflow:hidden;--bar:var(--faint)}.track:last-child meter{--bar:var(--accent)}meter::-webkit-meter-bar{background:transparent;border:0;border-radius:0;height:100%}meter::-webkit-meter-optimum-value{background:var(--bar);border-radius:3px}meter::-moz-meter-bar{background:var(--bar)}.evidence{border-top:1px solid var(--line);padding-top:17px}ul{padding:0;margin:9px 0 18px;list-style:none}li{position:relative;padding:0 0 3px 17px;font-size:14px}li:before{content:"";position:absolute;left:1px;top:.62em;width:5px;height:5px;background:var(--accent);border-radius:50%}.end{border-top:1px solid var(--line);padding-top:14px;font-size:13px;flex-wrap:wrap}footer{margin:18px 0 36px;color:var(--dim);font-size:13px;flex-wrap:wrap}
@media(max-width:850px){.grid{grid-template-columns:1fr;gap:14px}.browser{padding:9px}.browser .label{display:none}#list{display:flex;flex-wrap:wrap;gap:4px}#list button{border:1px solid var(--line);min-height:34px;padding:6px 9px;font-size:13px}#list em{display:none}.brand svg{width:184px}.intro{padding:22px 0}article{padding:20px}}
@media(max-width:555px){main{width:92%}header{padding:18px 0}header>span{display:none}.intro p{font-size:14px}#tabs{gap:5px;margin-bottom:12px}#tabs button{font-size:13px;padding:7px 10px}#tabs small{display:none}.hero{grid-template-columns:1fr;gap:14px;padding-top:16px}.number{text-align:left;display:flex;gap:9px;align-items:baseline}#gain{font-size:36px}.track{font-size:12px;grid-template-columns:44px minmax(0,1fr) 98px;gap:4px}.steps{gap:6px;font-size:12px}.eyebrow{font-size:11px}article{padding:15px}#scope{font-size:14px}.browser{max-height:142px;overflow:auto}#list button{font-size:12px;max-width:100%}#spec{display:none}footer{font-size:12px}}
@media print{body{background:white;color:black}.grid{display:block}.browser,#tabs,.steps,footer{display:none}article{break-inside:avoid}*{print-color-adjust:exact}}
`
const js = '(' + render.toString() + ')()'
const integrity = (str) => "'sha256-" + hash('sha256', str, 'base64') + "'"
const json = JSON.stringify(all).replace(
  /[<>&\u2028\u2029]/g,
  (s) => '\\u' + s.charCodeAt(0).toString(16).padStart(4, '0'),
)
const result = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${integrity(js)}; style-src ${integrity(css)}; base-uri 'none'; form-action 'none'">
<title>Shrink Anything ${VERSION} · Field results</title><style>${css}</style></head>
<body><main><header><div class="brand">${wordmark}<span class="tag">v${VERSION}</span></div><span>FIELD RESULTS &nbsp; / &nbsp; 26 DEC 2026</span></header>
<section class="intro"><h1>What got smaller?</h1><p>Compare the same project before and after a change. Each view measures a different cost.</p></section>
<nav id="tabs" aria-label="Measurement"></nav>
<div class="grid"><nav class="browser" aria-label="Benchmark cases"><div class="label" id="spec">Projects</div><div id="list"></div></nav>
<article aria-labelledby="name">
<div class="row"><div class="eyebrow"><span id="verdict"></span></div><div class="steps"><button id="prev" type="button" aria-label="Previous case">←</button><span id="counter"></span><button id="next" type="button" aria-label="Next case">→</button></div></div>
<div class="hero" aria-live="polite"><div><h2 id="name"></h2><p id="scope"></p></div><div class="number"><div id="gain"></div><span id="description"></span></div></div>
<div id="charts"></div><section class="evidence"><h3>What was checked</h3><ul id="checks"></ul></section>
<div class="end"><a id="link" target="_blank" rel="noopener noreferrer"></a><code id="code"></code></div></article></div>
<noscript>Enable JavaScript to compare the bundled results, or read docs/benchmarks.md in the source archive.</noscript>
<footer><span>Self-contained report · Windows x64 · Node 26.15.1</span><span>Use ← and → to browse cases</span></footer>
</main><script type="application/json" id="data">${json}</script><script>${js}</script></body></html>\n`
assert.ok(process.argv[2], 'Supply a new output file.')
writeFileSync(process.argv[2], result, { flag: 'wx' })
console.log(all.length + ' cases across ' + scopes.length + ' views.')
