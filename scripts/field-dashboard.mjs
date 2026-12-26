// node scripts/field-dashboard.mjs results.json out.html
// Generate a self-contained field report. The repository under test is never loaded.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const [input, output] = process.argv.slice(2)
if (!input || !output || resolve(input) === resolve(output)) {
  throw Error('Usage: node scripts/field-dashboard.mjs results.json out.html')
}
const report = JSON.parse(readFileSync(input, 'utf8').replace(/^\uFEFF/, ''))
const logo = readFileSync(new URL('../docs/assets/wordmark.svg', import.meta.url)).toString('base64')
const esc = (value) =>
  String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
const integrity = (text) => "'sha256-" + createHash('sha256').update(text).digest('base64') + "'"
const number = (n) => n.toLocaleString('en-US', { maximumFractionDigits: 3 })
const count = (n, term) => number(n) + ' ' + term + (n === 1 ? '' : 's')
const size = (n) => {
  const exp = n < 1024 ? 0 : Math.min(Math.floor(Math.log(n) / Math.log(1024)), 4)
  return (exp ? (n / 1024 ** exp).toFixed(1) : number(n)) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][exp]
}
const seconds = (ms) => (ms / 1000).toFixed(Number.isInteger(ms) ? 3 : 4) + ' s'
const memory = (kib) => (kib / 1024).toFixed(1) + ' MiB'
const integer = (n) => Number.isSafeInteger(n) && n >= 0
const hash = (value) => typeof value === 'string' && /^[a-f\d]{64}$/i.test(value)
function stats(samples, field) {
  const values = samples
    .map((s) => s[field])
    .filter((n) => n != null)
    .sort((a, b) => a - b)
  if (!values.length) return null
  const i = Math.floor(values.length / 2)
  const median = values.length % 2 ? values[i] : (values[i - 1] + values[i]) / 2
  return { median, min: values[0], max: values.at(-1), n: values.length }
}

if (!Array.isArray(report.workloads) || !report.workloads.length)
  throw Error('Expected recorded field scans.')
const records = report.workloads.map((w, index) => {
  const { project, revision, samples, warnings, examples, eligible, summary: s } = w
  if (
    typeof project !== 'string' ||
    !/^[\w.-]+\/[\w.-]+$/.test(project) ||
    project.split('/').some((part) => part === '.' || part === '..') ||
    !/^(?:[\da-f]{40}|[\da-f]{64})$/i.test(revision) ||
    !hash(w.fingerprint) ||
    !hash(w.digest) ||
    !s ||
    ![s.files, s.bytes, s.protected, s.eligible, s.review, s.estimatedBytes].every(integer) ||
    !Array.isArray(samples) ||
    !samples.length ||
    !samples.every(
      (run) =>
        [run.wallMs, run.elapsedMs, run.peakKiB].every(integer) &&
        (run.nodeCpuMs == null || integer(run.nodeCpuMs)),
    ) ||
    ![warnings, examples, eligible].every(Array.isArray) ||
    !warnings.every((value) => typeof value === 'string') ||
    !Object.values(s.languages).every(integer)
  ) {
    throw Error('Invalid field sample at workload ' + (index + 1))
  }
  return {
    ...w,
    slug: 'https://github.com/' + project,
    s,
    wall: stats(samples, 'wallMs'),
    elapsed: stats(samples, 'elapsedMs'),
    peak: stats(samples, 'peakKiB'),
    cpu: stats(samples, 'nodeCpuMs'),
  }
})
const total = (fn) => records.reduce((sum, w) => sum + fn(w), 0)
const repositories = records.length
const scans = total((w) => w.samples.length)
const repeated = records.filter((w) => w.samples.length >= 2).length
const sum = (key) => total((w) => w.s[key])
const warnings = total((w) => w.warnings.length)
const maxTime = Math.max(...records.map((w) => w.wall.median))
const platform = report.platform === 'win32' ? 'Windows' : esc(report.platform)
const arrow = '<span class="out" aria-hidden="true">↗</span>'
const external = (href, label, title) =>
  `<a href="${esc(href)}" title="${esc(title)}" target="_blank" rel="noopener noreferrer">${esc(label)} ${arrow}</a>`

function location(w, path, line) {
  const parts = path.split('/')
  const label = path + ':' + line
  if (!integer(line) || line < 1 || parts.some((p) => !p || p === '..' || p === '.')) return esc(label)
  const link = w.slug + '/blob/' + w.revision + '/' + parts.map(encodeURIComponent).join('/') + '#L' + line
  return external(link, label, 'Open this location at the scanned commit')
}

function measurements(w) {
  const columns = [
    ['Wall (ms)', 'wallMs', w.wall],
    ['Scanner (ms)', 'elapsedMs', w.elapsed],
    ...(w.cpu ? [['Node CPU (ms)', 'nodeCpuMs', w.cpu]] : []),
    ['Node peak (KiB)', 'peakKiB', w.peak],
  ]
  const rows = w.samples
    .map(
      (run, i) =>
        `<tr><th scope="row">${i + 1}</th>${columns
          .map(([, key]) => `<td>${run[key] == null ? '—' : number(run[key])}</td>`)
          .join('')}</tr>`,
    )
    .join('')
  const summary = (label, render) =>
    `<tr><th scope="row">${label}</th>${columns.map(([, , m]) => `<td>${render(m)}</td>`).join('')}</tr>`
  return `<h3>Recorded samples</h3>
    <div class="scroll" tabindex="0" role="region" aria-label="Run measurements for ${esc(w.project)}">
    <table class="mini"><thead><tr><th scope="col">Run</th>${columns
      .map(([label]) => `<th scope="col">${label}</th>`)
      .join('')}</tr></thead>
    <tbody>${rows}</tbody><tfoot>${summary('Median', (m) => number(m.median))}
    ${w.samples.length > 1 ? summary('Range', (m) => (m.n < 2 ? '—' : number(m.min) + '–' + number(m.max))) : ''}
    </tfoot></table></div>
    ${w.cpu && w.cpu.n < w.samples.length ? '<p>Missing CPU readings are excluded from the median.</p>' : ''}
    <p>${w.samples.length > 1 ? 'Input fingerprint and result digest matched across all recorded runs.' : 'One recorded run. Repeatability is unmeasured.'}</p>`
}

function details(w) {
  const languages = Object.entries(w.s.languages)
    .map(([name, n]) => esc(name) + ' ' + number(n))
    .join(' · ')
  const issues = w.warnings.length
    ? `<section class="issues"><h3>${count(w.warnings.length, 'scan warning')}</h3>
    <ul>${w.warnings.map((value) => '<li>' + esc(value) + '</li>').join('')}</ul></section>`
    : ''
  const eligible = w.eligible.length
    ? `<section><h3>Eligible findings</h3>
    ${w.s.eligible !== w.eligible.length ? `<p>${number(w.s.eligible)} of ${number(w.eligible.length)} records fit without overlapping edits.</p>` : ''}
    <ul class="findings">${w.eligible
      .map(
        ([id, rule, path, line, name]) =>
          `<li><code class="mint">${esc(id)}</code><code>${esc(rule)}</code>
      <span><code>${location(w, path, line)}</code>${name ? '<small>' + esc(name) + '</small>' : ''}</span></li>`,
      )
      .join('')}</ul></section>`
    : ''
  const examples = w.examples.length
    ? `<details><summary>Example locations · ${number(w.examples.length)}</summary>
    <p>Up to six findings in scanner order. Some may also appear in the eligible list.</p>
    <ul class="findings examples">${w.examples
      .map(
        ([rule, path, line]) => `<li><code>${esc(rule)}</code><code>${location(w, path, line)}</code></li>`,
      )
      .join('')}</ul></details>`
    : ''
  return `<div class="details">
    <div class="pair"><div>${measurements(w)}</div>
    <div class="scope"><h3>Scan scope</h3>
      <p>${count(w.s.files, 'indexed file')} · ${number(w.s.protected)} protected · ${number(w.s.bytes)} bytes</p>
      ${languages ? '<p>' + languages + '</p>' : ''}
      <p>${number(w.s.eligible)} eligible · ${number(w.s.review)} for manual review · ${size(w.s.estimatedBytes)} estimated savings</p>
      <details><summary>Revision and hashes</summary>
      <dl class="hashes"><dt>Commit</dt><dd><code>${external(w.slug + '/commit/' + w.revision, w.revision, 'Open commit on GitHub')}</code></dd>
        <dt>Input fingerprint</dt><dd><code>${esc(w.fingerprint)}</code></dd>
        <dt>Result digest</dt><dd><code>${esc(w.digest)}</code></dd>
      </dl></details>
    </div></div>${issues}${eligible}${examples}
    </div>`
}

const columns = [
  ['project', 'Repository'],
  ['files', 'Files'],
  ['wall', 'Wall time'],
  ['peak', 'Node peak'],
  ['eligible', 'Eligible'],
  ['review', 'Review'],
  ['warnings', 'Warnings'],
]
const headers = columns
  .map(
    ([key, label]) =>
      `<th scope="col" class="${key}"${key === 'wall' ? ' aria-sort="descending"' : ''}>
   <button type="button" data-sort="${key}">${label}<span aria-hidden="true"></span></button></th>`,
  )
  .join('')
const sortOptions = columns
  .flatMap(([key, label]) =>
    ['desc', 'asc'].map(
      (dir) =>
        `<option value="${key}-${dir}"${key === 'wall' && dir === 'desc' ? ' selected' : ''}>${label} ${dir === 'asc' ? '↑' : '↓'}</option>`,
    ),
  )
  .join('')
const chevron = '<svg aria-hidden="true" viewBox="0 0 16 16"><path d="m6 3.5 4.5 4.5L6 12.5"/></svg>'

function record(w, i) {
  const { s, wall, peak, project, revision } = w
  const [owner, name] = project.split('/')
  const width = maxTime ? (1000 * wall.median) / maxTime : 0
  const values = {
    project,
    files: s.files,
    wall: wall.median,
    peak: peak.median,
    eligible: s.eligible,
    review: s.review,
    warnings: w.warnings.length,
  }
  const attributes = Object.entries(values)
    .map(([k, v]) => `data-${k}="${esc(v)}"`)
    .join(' ')
  const wallLabel =
    wall.n === 1 ? '1 run' : `${number(wall.n)} runs · ${(wall.min / 1000).toFixed(3)}–${seconds(wall.max)}`
  const label = (input) => `<span class="mobile-label">${input}</span>`
  return `<tbody ${attributes}>
    <tr class="row">
      <th scope="row">
        <button type="button" id="toggle-${i}" class="toggle" aria-controls="detail-${i}" aria-expanded="false">
          ${chevron}<span><span class="owner">${esc(owner)}/</span>${esc(name)}</span>
        </button>
        <span class="revision">${external(w.slug + '/commit/' + revision, revision.slice(0, 9), 'Open commit ' + revision + ' on GitHub')}</span>
      </th>
      <td class="files">${label('Files')}${number(s.files)}<small>${size(s.bytes)}</small></td>
      <td class="wall">${label('Wall time')}<div class="duration">
        <svg class="bar" aria-hidden="true" viewBox="0 0 1000 8" preserveAspectRatio="none">
          <rect width="${width.toFixed(3)}" height="8" fill="currentColor"/></svg>
        <strong>${seconds(wall.median)}</strong></div>
        <small>${wallLabel}</small>
      </td>
      <td class="peak">${label('Node peak')}${memory(peak.median)}</td>
      <td class="eligible">${label('Eligible')}<span class="${s.eligible ? 'mint' : 'zero'}">${number(s.eligible)}</span>
        ${s.eligible ? '<small>' + size(s.estimatedBytes) + '</small>' : ''}</td>
      <td class="review">${label('Review')}<span class="${s.review ? '' : 'zero'}">${number(s.review)}</span></td>
      <td class="warnings">${label('Warnings')}<span class="${w.warnings.length ? 'amber' : 'zero'}">${number(w.warnings.length)}</span></td>
    </tr>
    <tr class="extra" hidden id="detail-${i}"><td colspan="7">
      <section role="region" aria-labelledby="toggle-${i}">${details(w)}</section>
    </td></tr>
  </tbody>`
}

// Browser logic operates on pre-rendered rows. No untrusted strings enter script source.
function interactions() {
  const byId = (id) => document.getElementById(id)
  const table = byId('projects')
  const groups = Array.from(table.tBodies)
  const query = byId('query')
  const scope = byId('filter')
  const sortBy = byId('mobile-sort')
  const buttons = Array.from(table.tHead.querySelectorAll('button'))
  const status = byId('status')
  let order = 'wall-desc'
  function toggle(group, open) {
    group.querySelector('.toggle').setAttribute('aria-expanded', String(open))
    group.rows[1].hidden = !open
  }
  for (const group of groups) {
    group.rows[0].addEventListener('click', (event) => {
      if (!event.target.closest('a')) toggle(group, group.rows[1].hidden)
    })
    group.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !group.rows[1].hidden) {
        toggle(group, false)
        group.querySelector('.toggle').focus()
      }
    })
  }
  function filter() {
    const term = query.value.trim().toLowerCase()
    let shown = 0
    for (const group of groups) {
      const match = group.dataset.project.toLowerCase().includes(term)
      group.hidden = !match || (scope.value !== '' && !Number(group.dataset[scope.value]))
      if (!group.hidden) shown++
    }
    status.textContent = shown + ' of ' + groups.length
    byId('empty').hidden = shown > 0
    byId('clear').hidden = !term && !scope.value
  }
  function sort(value) {
    order = value
    const [key, direction] = value.split('-')
    const up = direction === 'asc'
    for (const b of buttons) {
      if (b.dataset.sort === key) b.parentElement.setAttribute('aria-sort', up ? 'ascending' : 'descending')
      else b.parentElement.removeAttribute('aria-sort')
    }
    groups.sort((a, b) => {
      const names = a.dataset.project.localeCompare(b.dataset.project, 'en')
      const diff = key === 'project' ? names : Number(a.dataset[key]) - Number(b.dataset[key])
      return (up ? diff : -diff) || names
    })
    for (const group of groups) table.append(group)
    sortBy.value = value
  }
  for (const b of buttons)
    b.addEventListener('click', () => {
      const key = b.dataset.sort
      const [old, dir] = order.split('-')
      const asc = key === old ? dir === 'desc' : key === 'project'
      sort(key + (asc ? '-asc' : '-desc'))
    })
  sortBy.addEventListener('change', () => sort(sortBy.value))
  query.addEventListener('input', filter)
  scope.addEventListener('change', filter)
  byId('clear').addEventListener('click', () => {
    query.value = scope.value = ''
    filter()
    query.focus()
  })
  document.addEventListener('keydown', (event) => {
    if (
      event.key === '/' &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !['INPUT', 'SELECT'].includes(event.target.tagName)
    ) {
      event.preventDefault()
      query.focus()
    }
  })
  filter()
}
// HTML tokenization normalizes line endings before CSP verifies the inline script.
const script = '(' + interactions.toString().replace(/\r\n?/g, '\n') + ')()'

const css = `
:root{color-scheme:dark;--bg:#111413;--surface:#191E1C;--lift:#202723;--ink:#F3F0E7;--mint:#49E7AD;--amber:#F6C16F;--muted:#AFBDB6;--dim:#93A69C;--line:#333D37;--rule:#435149;--mono:ui-monospace,"SFMono-Regular",Consolas,"Liberation Mono",monospace}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;font-variant-numeric:tabular-nums}
h1,h2,h3,p,dl,dd,ul{margin:0}
h1,h2,h3{line-height:1.16;font-weight:650;letter-spacing:-.035em}
h1{font-size:clamp(34px,3.8vw,52px);letter-spacing:-.05em}
h2{font-size:25px}
h3{font-size:17px;letter-spacing:-.02em}
a{color:inherit;text-underline-offset:3px;text-decoration-color:var(--rule)}
a:hover,button:hover,summary:hover{color:var(--mint)}
a:hover{text-decoration-color:currentColor}
button,input,select{font:inherit;color:inherit;background:transparent;border:0;min-width:0;padding:0}
button,summary,select{cursor:pointer}
button{border-radius:4px}
:focus-visible{outline:3px solid var(--mint);outline-offset:3px}
code,.revision,.machine,.version,.date,kbd{font-family:var(--mono)}
code{font-size:13px;overflow-wrap:anywhere;unicode-bidi:isolate}
small{display:block;color:var(--muted);font:400 12.5px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;margin-top:3px;font-variant-numeric:tabular-nums}
.mint{color:var(--mint)}
.amber{color:var(--amber)}
.zero{color:var(--dim);font-weight:400}
.wrap{width:min(1360px,93%);margin:auto}
header{border-bottom:1px solid var(--line)}
.top,.intro,.tools,.search,.duration,.legend,footer{display:flex;align-items:center}
.top{min-height:74px;gap:15px}
.top img{width:232px;height:auto}
.version,.machine,.date{font-size:13px;color:var(--muted)}
.machine{margin-left:auto}
.top a{font-size:14px;font-weight:550;padding-left:22px;border-left:1px solid var(--line);margin-left:7px;text-decoration:none}
.top a span{color:var(--mint);padding-left:4px}
.intro{justify-content:space-between;align-items:flex-end;gap:24px;padding:38px 0 25px}
.intro p{color:var(--muted);margin-top:9px}
.repeat{display:flex;align-items:center;gap:9px;color:var(--muted);font-size:14px;max-width:380px}
.repeat svg{width:19px;height:19px;fill:none;stroke:var(--mint);stroke-width:1.7;flex:none}
.totals{display:grid;grid-template-columns:repeat(4,1fr);background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:21px 0}
.totals>div{padding:0 clamp(16px,2.4vw,36px);display:flex;flex-direction:column;justify-content:center}
.totals>div+div{border-left:1px solid var(--line)}
.totals dt{color:var(--muted);font-weight:550;font-size:14px}
.totals dd{font-size:clamp(30px,3vw,42px);font-weight:650;letter-spacing:-.04em;line-height:1.15;margin:3px 0}
.totals small{font-size:13px}
.tools{gap:10px;flex-wrap:wrap;margin:32px 0 14px}
.search,select{background:var(--surface);border:1px solid var(--rule);border-radius:9px;height:41px;font-size:14px}
.search{width:clamp(235px,22vw,310px);padding:0 12px;gap:10px}
.search svg{width:18px;height:18px;fill:none;stroke:var(--muted);stroke-width:1.65;flex:none}
.search:focus-within{outline:2px solid var(--mint);outline-offset:1px}
.search input{flex:1;outline:none}
::placeholder{color:var(--muted);opacity:1}
kbd{padding:0 6px;border:1px solid var(--rule);border-radius:4px;color:var(--muted);font-size:12px}
select{padding:0 12px}
#status,#clear,.legend{font-size:13px;color:var(--muted)}
#status{margin-left:5px}
#clear{color:var(--mint);padding:5px}
.legend{margin-left:auto;gap:9px}
.legend::before{content:"";width:20px;height:5px;border-radius:4px;background:var(--mint)}
#mobile-sort,.mobile-label{display:none}
table{width:100%;border-spacing:0;text-align:right}
th{font-weight:550}
#projects{table-layout:fixed;border-bottom:1px solid var(--line)}
#projects>thead th{background:var(--lift);position:sticky;top:0;z-index:1}
#projects>thead th:first-child{border-radius:8px 0 0 8px}
#projects>thead th:last-child{border-radius:0 8px 8px 0}
#projects>thead button{display:inline-flex;align-items:center;justify-content:flex-end;gap:4px;width:100%;height:44px;color:var(--muted);font-size:13px;font-weight:600;white-space:nowrap}
#projects>thead .project button,#projects>thead .wall button{justify-content:flex-start}
#projects>thead button span{width:12px}
#projects>thead button span::after{content:"↕";opacity:.5}
#projects>thead [aria-sort] button,#projects>thead button:hover{color:var(--mint)}
#projects>thead [aria-sort=descending] span::after{content:"↓";opacity:1}
#projects>thead [aria-sort=ascending] span::after{content:"↑";opacity:1}
#projects>thead :focus-visible{outline-offset:-3px}
.project{width:25%}
.files{width:10%}
.wall{width:26%}
.peak{width:12%}
.eligible,.review{width:8.5%}
.warnings{width:10%}
#projects>thead th,.row>th,.row>td{padding:0 clamp(9px,1.15vw,18px)}
#projects>thead .wall,.row>.wall{padding-left:clamp(18px,2.4vw,34px);text-align:left}
#projects>tbody+tbody>.row>*{border-top:1px solid var(--line)}
.row{cursor:pointer}
.row:hover,.row:has([aria-expanded=true]){background:var(--surface)}
.row>th,.row>td{padding-block:14px;height:76px;font-weight:550;vertical-align:middle}
.row>th{text-align:left}
.toggle{display:flex;align-items:center;gap:10px;max-width:100%;text-align:left;font-size:15px;font-weight:650;overflow-wrap:anywhere}
.toggle svg{flex:none;width:16px;height:16px;fill:none;stroke:var(--muted);stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}
.toggle[aria-expanded=true] svg{transform:rotate(90deg);stroke:var(--mint)}
.owner{font-weight:400;color:var(--muted)}
.revision{display:block;margin-left:26px;margin-top:3px;font-size:12.5px;color:var(--dim)}
.out{font:12px/1 system-ui,sans-serif}
.duration{gap:12px}
.duration strong{font-weight:600;min-width:9ch;white-space:nowrap;text-align:right}
.bar{display:block;flex:1;min-width:0;height:7px;border-radius:3px;color:var(--mint);background:#313E38;overflow:hidden}
.peak,.eligible small{white-space:nowrap}
.extra>td{text-align:left;padding:0}
.details{padding:22px clamp(18px,3vw,48px) 25px;background:var(--surface);box-shadow:inset 3px 0 var(--mint);font-size:14px}
.pair{display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1fr);gap:clamp(24px,4vw,64px)}
.pair>div{min-width:0}
.details p{color:var(--muted);margin:10px 0 0}
.details h3{margin-bottom:12px}
.details>section,.details>details{border-top:1px solid var(--line);margin-top:20px;padding-top:18px}
details{margin-top:14px}
summary{font-weight:550}
summary::marker{color:var(--mint)}
.hashes{font-size:13px}
.hashes dt{margin-top:10px;color:var(--muted)}
.scroll{overflow:auto}
.mini{font-size:13px;white-space:nowrap}
.mini th,.mini td{padding:7px 10px;border-bottom:1px solid var(--line)}
.mini th:first-child{text-align:left;padding-left:0}
.mini td:last-child,.mini th:last-child{padding-right:0}
.mini thead{color:var(--muted)}
.mini tfoot tr:first-child{color:var(--mint);font-weight:600}
.issues h3,.issues li::marker{color:var(--amber)}
.issues ul{padding-left:20px;overflow-wrap:anywhere}
.issues li+li{margin-top:6px}
.findings{list-style:none;padding:0}
.findings li{display:grid;grid-template-columns:14ch minmax(175px,.8fr) minmax(0,2fr);gap:12px;padding:8px 0;align-items:baseline}
.findings li+li{border-top:1px solid var(--line)}
.findings small{overflow-wrap:anywhere}
.examples li{grid-template-columns:minmax(175px,.9fr) minmax(0,2fr)}
#empty{text-align:center;color:var(--muted);padding:34px}
#method{padding:45px 0 32px}
.notes{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:clamp(20px,3.5vw,56px);margin-top:23px}
.notes h3{margin-bottom:10px}
.notes p,footer,noscript{font-size:14px;line-height:1.65;color:var(--muted)}
.notes p+p{margin-top:10px}
footer{padding:20px 0 38px;gap:20px;justify-content:space-between;border-top:1px solid var(--line);flex-wrap:wrap}
footer a{color:var(--mint)}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
@media(max-width:1100px){
  .pair{grid-template-columns:1fr}
  .totals small{font-size:12.5px}
  #projects>thead th,.row>th,.row>td{padding-inline:7px}
  #projects>thead button{font-size:12px;gap:3px}
}
@media(max-width:980px){
  .wrap{width:min(92%,860px)}
  .machine{display:none}
  .top a{margin-left:auto;border:0;padding-left:0}
  .intro{padding-top:27px;align-items:start;gap:12px;flex-direction:column}
  .repeat{max-width:none}
  .totals{grid-template-columns:repeat(2,1fr);padding:0}
  .totals>div{padding:16px 21px}
  .totals>div:nth-child(odd){border-left:0}
  .totals>div:nth-child(n+3){border-top:1px solid var(--line)}
  #mobile-sort{display:block}
  .legend{margin-left:auto}
  #projects,#projects>tbody,.extra,.extra>td{display:block;width:100%}
  #projects>thead{display:none}
  .row{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));align-items:start;padding:17px 0;gap:14px 12px}
  #projects>tbody+tbody>.row>*{border:0}
  #projects>tbody>.row{border-top:1px solid var(--line)}
  .row>th,.row>td,.row>.wall{padding:0;text-align:left;width:auto;height:auto;white-space:normal}
  .row>th,.row>.wall{grid-column:1/-1}
  .row>th{display:flex;align-items:center;justify-content:space-between;gap:10px}
  .row>.peak{grid-column:span 2}
  .revision{margin:0;white-space:nowrap}
  .mobile-label{display:block;color:var(--muted);font-size:12px;font-weight:450;margin-bottom:3px}
  .row>.wall{grid-row:2}
  .duration{gap:16px}
  .notes{grid-template-columns:1fr}
}
@media(max-width:660px){
  .top{gap:7px;min-height:62px}
  .top img{width:min(52%,214px)}
  .top a{font-size:13px}
  .version,kbd{display:none}
  .intro p,.repeat{font-size:13px}
  .totals>div{padding:15px}
  .totals dt{font-size:13px}
  .totals dd{font-size:28px}
  .totals small{font-size:12px}
  .tools{margin-top:22px;gap:10px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}
  .search,.legend{grid-column:1/-1;width:100%}
  .search input,select{font-size:14px}
  #status,#clear{margin:0;justify-self:start}
  #clear{padding:0;justify-self:end}
  .legend{font-size:12px}
  .row{grid-template-columns:repeat(3,minmax(0,1fr));gap:11px 8px}
  .row>.files,.row>.peak{grid-column:span 1}
  .row>.wall{grid-column:2/4}
  .row>.files{grid-row:2}
  .row>.peak{grid-row:3;grid-column:1/-1}
  .row>.peak .mobile-label{display:inline;margin-right:8px}
  .row>.peak{font-size:13px}
  .row small{font-size:12px}
  .toggle{font-size:14px;gap:4px}
  .revision{font-size:11.5px}
  .details{padding:18px 14px}
  .findings li,.examples li{grid-template-columns:1fr;gap:2px}
  .mini{font-size:12px}
  .duration{gap:5px}
  .pair{gap:20px}
  footer{font-size:13px}
}
@media print{
  :root{color-scheme:light;--bg:white;--surface:white;--lift:#eef2ee;--ink:#111413;--mint:#007954;--amber:#854c10;--muted:#37483e;--dim:#394b42;--line:#ccd5d0}
  header,.tools,footer a{display:none}
  .wrap{width:100%}
  .row,.totals,.notes>section{break-inside:avoid}
}
`

const metric = (label, value, note, tone = '') =>
  `<div><dt>${label}</dt><dd class="${tone}">${number(value)}</dd><small>${note}</small></div>`
const revisionCount = new Set(records.map((w) => w.project + '@' + w.revision)).size
const repos = (n) => number(n) + (n === 1 ? ' repository' : ' repositories')
const runs = new Set(records.map((w) => w.samples.length))
const runLabel = runs.size === 1 ? count(records[0].samples.length, 'run') + ' each' : 'Variable run counts'
const repeatStatus = repeated
  ? `<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8.5"/><path d="m6 10 3 3 5-6"/></svg>
    ${repos(repeated)} with matching inputs and results across repeated scans`
  : 'One sample per repository. Repeatability is unmeasured.'
const sorted = records.toSorted(
  (a, b) => b.wall.median - a.wall.median || a.project.localeCompare(b.project, 'en'),
)
const machine = 'Node ' + esc(report.node) + ' · ' + platform + ' ' + esc(report.arch)
const stamp = report.updated || report.started
const timestamp =
  stamp && Number.isFinite(Date.parse(stamp))
    ? `<span class="date">${report.updated ? 'Updated' : 'Started'} ${new Date(stamp).toISOString().slice(0, 16).replace('T', ' ')} UTC</span>`
    : ''
const policy = `default-src 'none'; script-src ${integrity(script)}; style-src ${integrity(css)}; img-src data:; base-uri 'none'; form-action 'none'`
const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<title>Repository benchmarks · Shrink Anything ${esc(report.shrink)}</title>
<style>${css}</style>
</head>
<body id="top">
<header><div class="wrap top">
  <img src="data:image/svg+xml;base64,${logo}" width="686" height="64" alt="Shrink Anything">
  <span class="version">v${esc(report.shrink)}</span>
  <span class="machine">${machine}</span>
  <a href="#method">Method &amp; limits <span aria-hidden="true">↓</span></a>
</div></header>
<main class="wrap">
  <section class="intro" aria-labelledby="title">
    <div><h1 id="title">Repository benchmarks</h1>
      <p>${count(revisionCount, 'pinned commit')} · ${count(scans, 'static scan')} · ${runLabel}</p></div>
    <div class="repeat">${repeatStatus}</div>
  </section>
  <dl aria-label="All repositories" class="totals">
    ${metric('Indexed files', sum('files'), size(sum('bytes')) + ' across ' + repos(repositories))}
    ${metric('Eligible edits', sum('eligible'), size(sum('estimatedBytes')) + ' estimated savings', 'mint')}
    ${metric('Manual review', sum('review'), 'Across ' + repos(records.filter((w) => w.s.review).length))}
    ${metric('Scan warnings', warnings, 'Across ' + repos(records.filter((w) => w.warnings.length).length), warnings ? 'amber' : '')}
  </dl>
  <section aria-label="Repository results">
    <div class="tools">
      <label class="search">
        <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="6.25"/><path d="m13 13 5 5"/></svg>
        <input id="query" type="search" autocomplete="off" spellcheck="false" aria-label="Find a repository" aria-keyshortcuts="/" placeholder="Find a repository">
        <kbd aria-hidden="true">/</kbd>
      </label>
      <select id="filter" aria-label="Filter repositories"><option value="">All repositories</option>
        <option value="eligible">Eligible edits</option><option value="review">Manual review</option><option value="warnings">Scan warnings</option>
      </select>
      <select id="mobile-sort" aria-label="Sort repositories">${sortOptions}</select>
      <span id="status" role="status" aria-label="Repositories shown">${number(repositories)} of ${number(repositories)}</span>
      <button id="clear" type="button" hidden>Clear filters</button>
      <span class="legend">Median wall time · 0 to ${seconds(maxTime)}</span>
    </div>
    <noscript>Enable JavaScript for filters, sorting and individual run details.</noscript>
    <table id="projects">
      <caption class="sr">Results by repository. Select a repository to see individual samples, file locations, finding IDs and warnings. Links open pinned revisions on GitHub.</caption>
      <thead><tr>${headers}</tr></thead>
      ${sorted.map(record).join('\n')}
    </table>
    <p id="empty" hidden>No repositories match these filters.</p>
  </section>
  <section id="method" aria-labelledby="method-title">
    <h2 id="method-title">Method &amp; limits</h2>
    <div class="notes">
      <section><h3>What was measured</h3>
        <p>Each run started a fresh Node process for a static scan of a clean checkout at the linked commit. Wall time includes Node startup and shutdown. Scanner time covers the scan itself. The harness did not flush the operating system file cache.</p>
        <p>${platform} ran on a shared machine under heavy concurrent load. Timing varies with machine contention. ${report.processor ? esc(report.processor) + ' · ' : ''}${machine}</p>
      </section>
      <section><h3>Reading the table</h3>
        <p>Times and peak memory show medians. Ranges span the lowest and highest recorded values. Bars use a fixed scale from zero to the longest median across all repositories. Open a row for individual runs.</p>
        <p>Node peak is the process maximum resident memory from <code>maxRSS</code>. It excludes the separate native TypeScript process. ${records.some((w) => w.cpu) ? 'Node CPU adds user and system CPU time for the Node process.' : ''}</p>
      </section>
      <section><h3>Interpreting findings</h3>
        <p>The harness stops if a repeated scan changes either the input fingerprint or the result digest covering the summary, findings and warnings. Repeat checks require at least two samples.</p>
        <p>Counts include each repository once. Eligible edits exclude overlaps. Manual review findings require inspection, and warnings may indicate incomplete coverage. No project tests ran. These counts cannot establish precision or verified savings.</p>
      </section>
    </div>
  </section>
  <footer><span>Shrink Anything v${esc(report.shrink)}</span>${timestamp}<a href="#top">Back to top ↑</a></footer>
</main>
<script>${script}</script>
</body>
</html>
`
writeFileSync(output, html, { flag: 'wx' })
console.log(repos(repositories) + ' · ' + count(scans, 'scan') + ' · ' + output)
