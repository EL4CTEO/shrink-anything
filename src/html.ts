import { hash } from 'node:crypto'
import { clean, labels, size } from './display.js'
import { select } from './edits.js'
import { kinds, report, type Analysis } from './engine.js'
import { clipboard } from './html/clipboard.js'
import { shortlist } from './html/shortlist.js'
import { profileFlags } from './scope.js'

// Geometry from docs/assets/wordmark.svg. Both palettes share the same master.
export const wordmark =
  '<svg xmlns="http://www.w3.org/2000/svg" width="686" height="64" viewBox="0 0 686 64" role="img" aria-label="Shrink Anything"><g transform="matrix(1 0 -0.25 1 18 0)" fill-rule="evenodd" stroke-width="2" stroke-linejoin="round"><path transform="translate(0 0)" fill="var(--ink)" stroke="var(--ink)" d="M6 5H44V17H14V38H6L0 32V11Z M38 59H0V47H30V26H38L44 32V53Z"/><path transform="translate(0 0)" fill="var(--green)" stroke="var(--green)" d="M18 26H26V38H18Z"/><path transform="translate(52 0)" fill="var(--ink)" stroke="var(--ink)" d="M0 5H14V26H30V5H44V59H30V38H14V59H0Z"/><path transform="translate(104 0)" fill="var(--ink)" stroke="var(--ink)" d="M0 5H36L42 11V33L35 40L44 59H28L20 41H14V59H0ZM14 17V29H28V17Z"/><path transform="translate(156 0)" fill="var(--ink)" stroke="var(--ink)" d="M0 5H14V59H0Z"/><path transform="translate(178 0)" fill="var(--ink)" stroke="var(--ink)" d="M0 59V5H14L32 33V5H46V59H32L14 31V59Z"/><path transform="translate(232 0)" fill="var(--ink)" stroke="var(--ink)" d="M0 5H14V25H18L28 5H44L30 31L44 59H28L18 38H14V59H0Z"/><path transform="translate(294 0)" fill="var(--green)" stroke="var(--green)" d="M0 59V11L6 5H36L42 11V59H28V42H14V59ZM14 17H28V30H14Z"/><path transform="translate(344 0)" fill="var(--green)" stroke="var(--green)" d="M0 59V5H14L32 33V5H46V59H32L14 31V59Z"/><path transform="translate(398 0)" fill="var(--green)" stroke="var(--green)" d="M0 5H15L22 21L29 5H44L29 36V59H15V36Z"/><path transform="translate(450 0)" fill="var(--green)" stroke="var(--green)" d="M0 5H38V17H26V59H12V17H0Z"/><path transform="translate(496 0)" fill="var(--green)" stroke="var(--green)" d="M0 5H14V26H30V5H44V59H30V38H14V59H0Z"/><path transform="translate(548 0)" fill="var(--green)" stroke="var(--green)" d="M0 5H14V59H0Z"/><path transform="translate(570 0)" fill="var(--green)" stroke="var(--green)" d="M0 59V5H14L32 33V5H46V59H32L14 31V59Z"/><path transform="translate(624 0)" fill="var(--green)" stroke="var(--green)" d="M6 5H42V17H14V47H28V40H22V28H42V53L36 59H6L0 53V11Z"/></g></svg>'

export function escape(value: string) {
  return clean(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

// A script data block is still raw text to the HTML tokenizer. Never emit a
// literal angle bracket there, even inside a quoted JSON value.
function json(value: unknown) {
  return JSON.stringify(value, (_, item) => (typeof item === 'string' ? clean(item) : item)).replace(
    /[<>&\u2028\u2029]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
}

const number = (value: number) => value.toLocaleString('en-US')
const integrity = (text: string) => "'sha256-" + hash('sha256', text, 'base64') + "'"

export function html(a: Analysis): string {
  const { summary: s, warnings, fingerprint, findings, version, elapsedMs, cached } = report(a)
  // Resolve conflicts before discarding edit ranges. Only publish the outcome.
  const ready = new Set(select(a.findings))
  const seen = new Set<string>()
  const ambiguous = new Set<string>()
  for (const { id } of findings) {
    if (seen.has(id)) ambiguous.add(id)
    seen.add(id)
  }
  const items = findings.map((f, index) => {
    const original = a.findings[index]
    // Validate before display sanitization, which can remove control sequences.
    let status = 'review'
    if (typeof f.id !== 'string' || !/^[a-f0-9]{12}$/.test(f.id) || ambiguous.has(f.id)) status = 'invalid'
    else if (f.kind === 'code' && f.rule === 'ts.unused-export') status = 'surface'
    else if (ready.has(original)) status = 'ready'
    else if (f.risk === 'safe' && original.edits?.length) status = 'overlap'
    // Findings can carry richer internal metadata. Publish only fields the
    // viewer uses, including on nested locations.
    const { id, path, line, name, rule, kind, title, evidence, risk, bytes } = f
    const related = f.related?.map(({ path, line, name }) => ({ path, line, name }))
    return {
      id,
      path,
      line,
      name,
      rule,
      kind,
      title,
      evidence,
      risk,
      bytes,
      related,
      status,
      size: size(bytes),
    }
  })
  const canSelect = items.some((item) => item.status === 'ready')
  const scoped = Boolean(a.options.only?.length || a.options.exclude?.length || a.options.entries?.length)
  const snapshot =
    typeof fingerprint === 'string' && /^[a-f0-9]{64}$/.test(fingerprint) ? fingerprint : undefined
  const title = escape(s.name)
  const groups = kinds
    .map((kind) => ({ kind, count: findings.filter((f) => f.kind === kind).length }))
    .filter((group) => group.count)
  const editable = findings.filter((f) => f.risk === 'safe').length
  const filter = (value: string, label: string, count: number) =>
    `<button type="button" value="${value}" aria-pressed="${!value}">${label} <span>${number(count)}</span></button>`
  const bar = groups.map(({ kind }) => `<span class="${kind}" data-kind="${kind}"></span>`)
  const languages = Object.entries(s.languages).map(([name, count]) => `${escape(name)} ${number(count)}`)
  const sheet = style + groups.map(({ kind, count }) => `.distribution .${kind}{flex:${count}}`).join('')
  const policy = `default-src 'none'; script-src ${integrity(app)}; style-src ${integrity(sheet)}; base-uri 'none'; form-action 'none'`

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Shrink Anything</title>
<style>${sheet}</style>
</head>
<body>
<header><div class="wrap top">
  ${wordmark}<span class="version">v${escape(version)}</span>
  <span class="snapshot">${cached ? 'Cached scan' : 'Scan'} <code title="${escape(fingerprint)}">${escape(fingerprint.slice(0, 10))}</code></span>
  <button id="theme" aria-label="Toggle color theme" title="Toggle color theme">
    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path fill="currentColor" d="M12 3a9 9 0 0 0 0 18Z"/></svg>
  </button>
</div></header>
<main class="wrap">
  <section class="summary" aria-label="Scan summary">
    <div><h1>${title}</h1>
      <p class="meta">${number(s.files)} ${s.files === 1 ? 'file' : 'files'} · ${size(s.bytes)} · ${number(s.protected)} protected · ${number(elapsedMs)} ms</p>
    </div>
    <dl>
      <div><dt>Potential savings</dt><dd>${size(s.estimatedBytes)}</dd></div>
      <div><dt>Ready to test</dt><dd>${number(s.eligible)}</dd></div>
      <div><dt>Review only</dt><dd>${number(s.review)}</dd></div>
    </dl>
  </section>
  ${
    findings.length
      ? `
  <div class="distribution" aria-hidden="true">${bar.join('')}</div>
  <div id="kinds" role="group" aria-label="Filter by kind">
    ${filter('', 'All kinds', findings.length)}
    ${groups.map(({ kind, count }) => filter(kind, `<i class="${kind}"></i>${labels[kind]}`, count)).join('')}
  </div>`
      : ''
  }
  ${
    warnings.length
      ? `<details class="warnings"><summary>${number(warnings.length)} scan warning${warnings.length === 1 ? '' : 's'}</summary>
    <ul>${warnings.map((w) => `<li>${escape(w)}</li>`).join('')}</ul></details>`
      : ''
  }
  <section aria-labelledby="heading">
    <div class="tools">
      <h2 id="heading">Findings</h2>
      <div id="risk" role="group" aria-label="Filter by editability">
        ${filter('', 'All', findings.length)}${filter('safe', 'Editable', editable)}${filter('review', 'Review', s.review)}
      </div>
      <label class="query">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
        <input id="query" type="search" aria-label="Search findings" aria-keyshortcuts="/" placeholder="Search paths, symbols or rules" autocapitalize="off" autocomplete="off" spellcheck="false">
        <kbd>/</kbd>
      </label>
      <select id="sort" aria-label="Sort findings"><option value="rank">Ranked</option><option value="bytes">Largest first</option><option value="path">File path</option></select>
    </div>
    <noscript>Enable JavaScript to filter findings and inspect evidence offline.</noscript>
    ${
      canSelect
        ? `
    <div id="shortlist" role="group" aria-label="Review shortlist" hidden>
      <label class="batch"><input id="batch" type="checkbox" autocomplete="off" aria-label="Select ready edits on this page"> Select page</label>
      <span id="tally" role="status"></span>
      <button id="clear" disabled>Clear</button>
      <button id="open" aria-haspopup="dialog" disabled>Review commands</button>
    </div>
    <dialog id="commands" aria-labelledby="review-title">
      <div class="detail-top">
        <h2 id="review-title">Review shortlist</h2>
        <button id="close" aria-label="Close shortlist"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg></button>
      </div>
      <details id="selection"><summary id="total"></summary><ul id="picked"></ul></details>
      <p>Run these commands from the project folder. This report never runs them or saves your selection.</p>
      <div id="steps"></div>
      <p id="feedback" role="status"></p>
    </dialog>`
        : ''
    }
    <div class="workbench">
      <div id="list">
        <div id="rows"></div>
        <div id="empty" hidden><h3>No matching findings</h3><button id="reset">Clear filters</button></div>
        <div id="pages"><span id="matches" role="status"></span>
          <button id="prev" aria-label="Previous page">Previous</button><button id="next" aria-label="Next page">Next</button>
        </div>
      </div>
      <aside id="detail" aria-label="Finding details" hidden></aside>
    </div>
  </section>
  <footer>
    <span>Potential savings count only non-overlapping edits. Verify changes before applying them.</span>
    <span>${languages.join(' · ')}</span>
  </footer>
</main>
<div id="notice" role="status" hidden></div>
<script type="application/json" id="data">${json({ labels, findings: items, scoped, fingerprint: snapshot, flags: profileFlags(a.options) })}</script>
<script>${app}</script>
</body></html>`
}

// The viewer reads inert JSON and inserts untrusted values only as text.
// Keep this script standalone so file:// works without any build assets.
const app = String.raw`
'use strict'
${shortlist}
const $ = id => document.getElementById(id)
const { labels, findings, fingerprint, scoped, flags } = JSON.parse($('data').textContent)
const picks = makeShortlist(fingerprint,flags)
const detail = $('detail'), rows = $('rows'), query = $('query')
const small = matchMedia('(max-width: 860px)')
const theme = dark => {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  $('theme').setAttribute('aria-pressed', String(dark))
}
theme(matchMedia('(prefers-color-scheme: dark)').matches)
$('theme').onclick = () => theme(document.documentElement.dataset.theme !== 'dark')

const el = (tag, cls, text) => {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}
const place = item => item.path + ':' + item.line
const dot = kind => {
  const marker = el('i', kind)
  marker.title = labels[kind]
  return marker
}
const badge = item => item.status === 'ready'
  ? el('span','badge safe','Ready') : item.status === 'overlap'
    ? el('span','badge overlap','Overlap') : el('span','badge review','Review')
const count = n => n.toLocaleString('en-US')
const scopeNote = 'This scan used filters. Add the same --only, --exclude or --entry options after shrink-anything.'
let timer
function notice(text) {
  clearTimeout(timer)
  $('notice').textContent = text
  $('notice').hidden = false
  timer = setTimeout(() => { $('notice').hidden = true }, 2500)
}
${clipboard}
function show(item, button) {
  const previous = rows.querySelector('[aria-current]')
  if (previous) {
    previous.removeAttribute('aria-current')
    if (small.matches) previous.setAttribute('aria-expanded', 'false')
    if (small.matches && previous === button) {
      detail.hidden = true
      return
    }
  }
  button.setAttribute('aria-current', 'true')
  if (small.matches) {
    button.setAttribute('aria-expanded', 'true')
    button.parentElement.after(detail)
  }
  detail.hidden = false
  const top = el('div', 'detail-top')
  top.append(dot(item.kind), labels[item.kind], badge(item), el('strong','',item.size))
  const where = el('code', 'location', place(item))
  const rule = el('code','rule',item.rule)
  const evidence = el('ul','evidence')
  for (const reason of item.evidence) evidence.append(el('li','',reason))
  detail.replaceChildren(top, el('h3','',item.title), where)
  if (item.name) detail.append(el('code','symbol',item.name))
  detail.append(el('h4','','Evidence'), evidence, rule)
  if (item.status === 'overlap') {
    detail.append(el('p','caution','This edit overlaps a higher-ranked change. Preview it separately. The shortlist counts only independent edits.'))
  }
  if (item.related && item.related.length) {
    const related = el('details','related')
    related.append(el('summary','','Related locations (' + count(item.related.length) + ')'))
    const list = el('ul')
    for (const loc of item.related) {
      const entry = el('li')
      entry.append(el('code','',place(loc) + (loc.name ? ' · ' + loc.name : '')))
      list.append(entry)
    }
    related.append(list)
    detail.append(related)
  }
  const commands = picks.details(item)
  if (commands.length) {
    const actions = el('div','actions')
    const heading = el('div', 'detail-top')
    heading.append(el('h4','','Command line'), copyButton('Copy ID',item.id,'ID ' + item.id))
    actions.append(heading)
    if (scoped) actions.append(el('p','caution',scopeNote))
    for (const [label, cmd] of commands) {
      const line = el('div','command')
      line.append(el('code','',cmd), copyButton(label,cmd,'Copy'))
      actions.append(line)
    }
    detail.append(actions)
  }
}

const dialog = $('commands')
const batch = $('batch')
const checks = new Map()
const tally = (items, bytes) => count(items.length) + ' selected · up to ' + count(bytes) + ' B'
function updateChecks() {
  if (!batch) return
  const { items, bytes, full } = picks.summary()
  let onPage = 0
  for (const [item, box] of checks) {
    box.checked = picks.has(item)
    if (box.checked) onPage++
    box.disabled = full && !box.checked
  }
  batch.checked = onPage > 0 && (onPage === checks.size || full)
  batch.indeterminate = onPage > 0 && !batch.checked
  batch.disabled = !checks.size || (full && !onPage)
  $('tally').textContent = items.length
    ? tally(items, bytes) + (full ? ' · Limit reached' : '')
    : 'Select ready edits to preview a plan'
  $('open').disabled = $('clear').disabled = !items.length
  $('shortlist').hidden = false
}
function choose(items, checked) {
  if (picks.change(items, checked)) notice('Select up to ' + picks.limit + ' edits at a time.')
  updateChecks()
}
function commandStep(title, hint, value, label) {
  const field = copyField(title, value)
  const heading = el('div', 'detail-top')
  heading.append(el('h3','',title), copyButton(label,value,'Copy',field))
  $('steps').append(heading, el('p','',hint), field)
}
function review() {
  const { items, bytes } = picks.summary()
  const commands = picks.commands()
  $('steps').replaceChildren()
  $('picked').replaceChildren()
  $('feedback').textContent = ''
  if (!commands) {
    if (dialog.open) dialog.close()
    return
  }
  $('total').textContent = tally(items, bytes)
  items.forEach((item, index) => {
    const row = el('li')
    const link = el('div')
    link.append(el('strong','',item.title), el('code','',place(item) + ' · ' + item.size))
    const remove = el('button','','Remove')
    remove.setAttribute('aria-label','Remove ' + item.title + ' at ' + place(item))
    remove.onclick = () => {
      choose([item], false)
      review()
      const buttons = $('picked').querySelectorAll('button')
      if (buttons.length) buttons[Math.min(index, buttons.length - 1)].focus()
      else if (!batch.disabled) batch.focus()
      else query.focus()
    }
    row.append(link, remove)
    $('picked').append(row)
  })
  if (scoped) $('steps').append(el('p','caution',scopeNote))
  commandStep('Preview changes', 'Review the read-only diff for all selected edits.', commands.plan, 'Copy plan command')
  if (commands.verify) {
    commandStep('Verify in temporary copies', 'Replace <trusted-check> with a check you trust before running this template.', commands.verify, 'Copy verification template')
  } else {
    $('steps').append(el('p','caution','Missing or invalid fingerprint. Rescan before verifying.'))
  }
  if (!dialog.open) dialog.showModal()
}
if (batch) {
  batch.onchange = () => choose(checks.keys(), batch.checked)
  $('clear').onclick = () => {
    picks.clear()
    updateChecks()
    if (batch.disabled) query.focus()
    else batch.focus()
  }
  $('open').onclick = review
  $('close').onclick = () => dialog.close()
  dialog.onclose = () => {
    if (dialog.open) return
    $('selection').open = false
    $('picked').replaceChildren()
    $('steps').replaceChildren()
  }
}

const index = findings.map(f => [f.path, f.name, f.title, f.id, f.rule, labels[f.kind],
  ...(f.related || []).map(loc => loc.path + ' ' + (loc.name || ''))].join(' ').toLowerCase())
const filters = {kinds:'', risk:''}
const lengthPerPage = 30
let page = 0, selected
function render() {
  const term = query.value.toLowerCase().trim()
  const matches = findings.filter((f,i) => (!filters.kinds || filters.kinds === f.kind)
    && (!term || index[i].includes(term)))
  for (const button of $('risk').children) {
    const n = button.value ? matches.filter(f => f.risk === button.value).length : matches.length
    button.lastElementChild.textContent = count(n)
  }
  const items = matches.filter(f => !filters.risk || filters.risk === f.risk)
  if ($('sort').value === 'bytes') items.sort((a,b) => b.bytes - a.bytes)
  if ($('sort').value === 'path') items.sort((a,b) => a.path.localeCompare(b.path) || a.line - b.line)
  const start = page * lengthPerPage
  const visible = items.slice(start, start + lengthPerPage)
  detail.hidden = true
  $('list').after(detail)
  rows.replaceChildren()
  checks.clear()
  const buttons = visible.map((item, i) => {
    const row = el('div','entry')
    const button = el('button','finding')
    if (picks.canPick(item)) {
      const label = el('label','pick')
      const checkbox = el('input')
      checkbox.type = 'checkbox'
      checkbox.autocomplete = 'off'
      checkbox.setAttribute('aria-label','Select ' + item.title + ' at ' + place(item))
      checkbox.onchange = () => choose([item], checkbox.checked)
      checks.set(item, checkbox)
      label.append(checkbox)
      row.append(label)
      button.setAttribute('aria-keyshortcuts','x')
      button.title = 'Press X to toggle selection'
    } else if (batch) row.append(el('span','pick'))
    button.setAttribute('aria-controls', 'detail')
    if (small.matches) button.setAttribute('aria-expanded', 'false')
    const description = el('span','description')
    description.append(el('strong','',item.title), el('code','', place(item)))
    const impact = el('span','impact')
    impact.append(badge(item),el('span','size',item.size))
    button.append(dot(item.kind), description, impact)
    button.onclick = () => { selected = item; show(item,button) }
    button.onkeydown = event => {
      if (event.key.toLowerCase() === 'x' && !event.ctrlKey && !event.altKey && !event.metaKey && !event.repeat && checks.has(item)) {
        event.preventDefault()
        choose([item], !picks.has(item))
        return
      }
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      const next = buttons[i + (event.key === 'ArrowUp' ? -1 : 1)]
      if (next) {
        event.preventDefault()
        next.focus()
        if (!small.matches) next.click()
      }
    }
    row.append(button)
    rows.append(row)
    return button
  })
  updateChecks()
  if (visible.length && !small.matches) {
    const i = Math.max(0,visible.indexOf(selected))
    selected = visible[i]
    show(selected, buttons[i])
  }
  $('list').parentElement.classList.toggle('clear', !visible.length)
  $('empty').hidden = !!visible.length
  $('pages').hidden = !visible.length
  $('prev').hidden = $('next').hidden = items.length <= lengthPerPage
  $('prev').disabled = page === 0
  $('next').disabled = start + lengthPerPage >= items.length
  const range = items.length > lengthPerPage ? count(start+1) + '–' + count(start + visible.length) + ' of ' : ''
  $('matches').textContent = range + count(items.length) + (items.length === 1 ? ' finding' : ' findings')
}
function setGroup(group,value) {
  filters[group] = value
  for (const button of $(group).children) button.setAttribute('aria-pressed', String(button.value === value))
  if (group === 'kinds') {
    for (const segment of document.querySelectorAll('[data-kind]')) {
      segment.classList.toggle('dim', !!value && segment.dataset.kind !== value)
    }
  }
}
function refresh() { page = 0; render() }
if (!findings.length) {
  $('empty').firstElementChild.textContent = 'No findings in this scan'
  $('reset').hidden = true
  for (const control of document.querySelectorAll('.tools button, .tools input, .tools select')) control.disabled = true
} else {
  for (const group of Object.keys(filters)) for (const button of $(group).children) {
    button.onclick = () => { setGroup(group,button.value); refresh() }
  }
  $('reset').onclick = () => {
    query.value = ''
    setGroup('kinds','')
    setGroup('risk','')
    refresh()
    query.focus()
  }
  $('sort').onchange = query.oninput = refresh
  for (const id of ['prev','next']) $(id).onclick = () => {
    page += id === 'next' ? 1 : -1
    render()
    rows.querySelector('.finding').focus()
    $('list').scrollIntoView({block:'start'})
  }
  document.addEventListener('keydown', event => {
    if (event.key === '/' && event.target !== query && !dialog?.open && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault()
      query.focus()
    }
  })
  small.addEventListener('change', render)
}
render()
`

const style = `
:root {
  color-scheme:light;
  --bg:#F3F0E7;--panel:#fffef9;--ink:#111413;--green:#007954;--mute:#59625d;
  --line:#d6d7cd;--soft:#efefe8;--selected:#e2f5eb;--amber:#884f10;--amber-bg:#faebd1;
  --mono:ui-monospace,"SFMono-Regular",Consolas,"Liberation Mono",monospace;
}
:root[data-theme=dark] {
  color-scheme:dark;
  --bg:#111413;--panel:#1b201e;--ink:#F3F0E7;--green:#49E7AD;--mute:#a6b0a9;
  --line:#343c37;--soft:#272e2a;--selected:#173c31;--amber:#f7c37a;--amber-bg:#3e3020;
}
* {box-sizing:border-box}
[hidden] {display:none!important}
body {margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;font-variant-numeric:tabular-nums}
h1,h2,h3,h4,p,dl,dd,ul {margin:0}
button,input,select {font:inherit;color:inherit;min-width:0}
button,select,summary {cursor:pointer}
button {border:0;background:transparent;padding:0;border-radius:6px}
button:disabled,select:disabled {opacity:.55;cursor:default}
button:not(:disabled):hover,summary:hover {color:var(--green)}
:focus-visible {outline:3px solid var(--green);outline-offset:3px}
code,kbd,.version,.size {font:13px/1.45 var(--mono)}
code {overflow-wrap:anywhere;unicode-bidi:isolate}
svg[viewBox="0 0 24 24"] {width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;flex:none}
.wrap {width:min(1280px,92%);margin-inline:auto}
header {border-bottom:1px solid var(--line)}
.top,.summary,.tools,#risk,#kinds,.query,.detail-top,.command,#pages,footer {display:flex;align-items:center}
.top {min-height:74px;gap:14px}
.top>svg {width:226px;max-width:60%;height:auto}
.version,.snapshot,.meta,footer,#pages {color:var(--mute)}
.version {font-size:12px}
.snapshot {margin-left:auto;font-size:13px}
.snapshot code {margin-left:5px}
#theme {display:grid;place-items:center;width:34px;height:34px;border:1px solid var(--line);border-radius:50%}
.summary {padding:38px 0 28px;gap:34px;justify-content:space-between}
.summary>div {min-width:0}
h1 {font-size:clamp(29px,3vw,42px);line-height:1.15;letter-spacing:-.045em;overflow-wrap:anywhere}
.meta {margin-top:8px}
dl {display:flex;flex:none}
dl div {display:flex;flex-direction:column-reverse;gap:6px;padding:0 clamp(20px,3vw,46px)}
dl div+div {border-left:1px solid var(--line)}
dl div:last-child {padding-right:0}
dt {color:var(--mute);font-weight:500;font-size:13px}
dd {font-size:clamp(26px,2.4vw,36px);line-height:1.1;font-weight:650;letter-spacing:-.035em}
dl div:first-child dd {color:var(--green)}
.code {--key:var(--green)}
.file {--key:#3a9eab}
.dep {--key:#6480c5}
.asset {--key:#a27bc3}
.duplicate {--key:#d49540}
.simplify {--key:#d0725e}
.distribution {display:flex;gap:3px;overflow:hidden;border-radius:4px}
.distribution span {height:9px;min-width:5px;background:var(--key)}
.dim {opacity:.24}
#kinds {flex-wrap:wrap;gap:5px;margin:12px 0 0 -7px}
#kinds button,#risk button {display:inline-flex;align-items:center;gap:7px;white-space:nowrap;font-size:13px;font-weight:550;min-height:32px}
#kinds button {padding:4px 8px}
#kinds button[aria-pressed=true] {background:var(--ink);color:var(--bg)}
#kinds span,#risk span {font-weight:450;opacity:.82}
i {display:inline-block;background:var(--key);height:9px;width:9px;border-radius:3px;flex:none}
.warnings {margin-top:18px;background:var(--amber-bg);padding:11px 16px;border-radius:9px;color:var(--amber)}
summary {font-weight:600}
ul {padding-left:18px}
li+li {margin-top:8px}
.warnings ul,.related ul {margin-top:12px;max-height:230px;overflow:auto;overflow-wrap:anywhere}
.tools {gap:12px;margin:34px 0 16px;flex-wrap:wrap}
h2 {letter-spacing:-.035em;font-weight:650;font-size:24px;margin-right:6px}
#risk,.query,select {background:var(--panel);border:1px solid var(--line);border-radius:9px;min-height:40px}
#risk {padding:3px;gap:2px}
#risk button {padding:0 12px;color:var(--mute)}
#risk button[aria-pressed=true] {background:var(--selected);color:var(--green)}
.query {margin-left:auto;gap:9px;padding:0 11px;color:var(--mute);width:clamp(280px,25vw,340px)}
.query:focus-within {outline:2px solid var(--green);outline-offset:1px}
.query input {outline:none!important;flex:1;background:none;border:0;padding:0;color:var(--ink);font-size:13px}
::placeholder {color:var(--mute);opacity:1}
kbd {border:1px solid var(--line);padding:0 5px;border-radius:4px;font-size:12px}
select {padding:0 11px;font-size:13px;font-weight:550}
.workbench {display:grid;grid-template-columns:minmax(0,1.52fr) minmax(390px,1fr);align-items:start;gap:20px}
.workbench.clear {display:block}
#list,#detail {background:var(--panel);border:1px solid var(--line);border-radius:14px}
#list,.finding,.pick input {scroll-margin-top:86px}
#shortlist {display:flex;align-items:center;gap:16px;background:var(--panel);border:1px solid var(--line);border-radius:11px;margin:0 0 14px;padding:8px 12px 8px 18px;font-size:13px}
.batch,.pick {display:flex;align-items:center}
.batch {gap:10px;font-weight:600;white-space:nowrap;min-height:32px}
.batch:has(:disabled) {color:var(--mute)}
label:has(input[type=checkbox]:enabled),input[type=checkbox]:enabled {cursor:pointer}
input[type=checkbox] {flex:none;margin:0;accent-color:var(--green);width:17px;height:17px}
#tally {color:var(--mute);margin-right:auto;overflow-wrap:anywhere}
#clear,#open,#picked button {min-height:34px;font-weight:600;white-space:nowrap}
#open {padding:6px 13px;background:var(--ink);color:var(--bg);border-radius:7px}
#open:enabled:hover {background:var(--green);color:var(--panel)}
#open:disabled {background:var(--soft);color:var(--mute);opacity:1}
.entry {display:flex;align-items:stretch}
.entry:first-child,.entry:first-child .finding {border-radius:13px 13px 0 0}
.entry:not(:first-child),#pages {border-top:1px solid var(--line)}
.entry:hover {background:var(--soft)}
.entry:has([aria-current]) {background:var(--selected);box-shadow:inset 4px 0 var(--green)}
.pick {width:35px;flex:none;justify-content:flex-end}
.pick+.finding {padding-left:12px}
.finding {text-align:left;width:100%;display:flex;align-items:flex-start;gap:13px;padding:17px 20px;border-radius:0}
.finding:focus-visible {outline-offset:-3px}
.finding i {margin-top:7px}
.description {flex:1;min-width:0}
.description strong,.description code {display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.description strong {font-size:15px;font-weight:600;letter-spacing:-.012em}
.description code {margin-top:5px;color:var(--mute)}
.impact {display:flex;align-items:center;gap:12px;align-self:center;flex:none}
.badge {display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;padding:3px 8px;border-radius:6px;line-height:1.5}
.safe {color:var(--green);background:var(--selected)}
[aria-current] .safe {background:var(--panel)}
.review {color:var(--amber);background:var(--amber-bg)}
.overlap {color:var(--mute);background:var(--soft)}
.size {text-align:right;width:9ch}
#pages {padding:13px 20px;gap:14px;font-size:13px}
#matches {margin-right:auto}
#pages button,#reset {font-weight:600;padding:4px 0}
#empty {padding:50px 20px;text-align:center}
#reset {margin-top:12px;color:var(--green)}
#detail {position:sticky;top:18px;padding:22px;overflow-wrap:anywhere;max-height:calc(100vh - 36px);overflow:auto}
@media (min-height:560px) {
  #shortlist {position:sticky;top:8px;z-index:1;box-shadow:0 4px 16px #11141308}
  #shortlist~.workbench #detail {top:78px;max-height:calc(100vh - 96px)}
}
.detail-top {gap:8px;font-size:13px;font-weight:550}
.detail-top strong {margin-left:auto;font:600 14px var(--mono)}
#detail h3 {margin-top:18px}
h3 {font-weight:650;font-size:21px;line-height:1.3;letter-spacing:-.025em}
.location,.rule,.symbol {display:block;margin-top:8px}
.location,.rule {color:var(--mute)}
.symbol {color:var(--green)}
h4 {font-size:14px;letter-spacing:-.01em;font-weight:650}
#detail>h4,.actions {border-top:1px solid var(--line);margin-top:20px;padding-top:17px}
.evidence {margin:10px 0 14px;line-height:1.55}
.evidence li::marker {color:var(--green)}
.rule {font-size:12px}
.related {margin-top:14px;font-size:13px}
.actions .detail-top {justify-content:space-between;flex-wrap:wrap}
.command {gap:12px;justify-content:space-between;background:var(--soft);border-radius:7px;margin-top:10px;padding:10px 12px}
.command code,.copy {font-size:12px}
.copy {display:inline-flex;align-items:center;gap:7px;color:var(--green);font-weight:600;padding:4px;white-space:nowrap}
.copy:hover {text-decoration:underline}
.copy::before {content:"";width:8px;height:10px;border:1.5px solid currentColor;border-radius:2px;box-shadow:-3px -3px 0 -1px var(--panel),-3px -3px 0 currentColor}
#commands {width:min(580px,94%);max-height:90vh;padding:24px;color:var(--ink);background:var(--panel);border:1px solid var(--line);border-radius:16px;box-shadow:0 22px 80px #11141340}
#commands::backdrop {background:#0b1411a6}
#commands .detail-top,#picked li {display:flex;justify-content:space-between;align-items:center}
#close {display:grid;place-items:center;flex:none;width:32px;height:32px;background:var(--soft)}
#selection {margin:16px 0;background:var(--selected);color:var(--green);border-radius:9px;padding:12px 14px}
#picked {padding:0;max-height:25vh;overflow:auto;color:var(--ink)}
#picked li {padding:10px 0;gap:16px;overflow-wrap:anywhere}
#picked li+li {margin:0;border-top:1px solid var(--line)}
#picked code {display:block;color:var(--mute);font-size:12px}
#picked button {font-size:12px;margin:0 6px}
#commands p,.caution {font-size:13px;color:var(--mute)}
#steps .detail-top {margin-top:16px}
#steps h3 {font-size:16px;letter-spacing:-.01em}
#commands .caution,.caution {margin-top:12px;padding:10px 12px;color:var(--amber);background:var(--amber-bg);border-radius:7px}
.clipboard {display:block;margin-top:8px;width:100%;resize:vertical;min-height:46px;padding:12px;border:1px solid var(--line);border-radius:8px;background:var(--soft);color:var(--ink);font:13px/1.5 var(--mono);overflow-wrap:anywhere}
#commands #feedback {margin-top:12px;min-height:20px;color:var(--green)}
#notice {position:fixed;z-index:2;bottom:18px;left:50%;transform:translateX(-50%);background:var(--ink);color:var(--bg);border-radius:9px;padding:12px 22px}
footer {gap:20px;align-items:flex-start;justify-content:space-between;padding:24px 0 36px;font-size:12px}
footer span:last-child {text-align:right}
@media (max-width:1080px) {
  .impact {flex-direction:column-reverse;gap:4px;align-items:flex-end}
  .workbench {gap:14px}
  .tools {gap:8px}
  .query {width:260px}
  #risk button {padding:0 9px}
}
@media (max-width:860px) {
  .workbench {display:block}
  #detail,#shortlist~.workbench #detail {position:static;border:0;border-radius:0;background:var(--panel);max-height:none;overflow:visible}
  .summary {align-items:stretch;flex-direction:column;gap:24px;padding-top:24px}
  dl div {flex:1;padding:0 16px}
  dl div:first-child {padding-left:0}
  .query {margin:0;width:auto;flex:1;min-width:220px}
  .tools h2 {width:100%}
  footer {flex-direction:column;gap:8px}
  footer span:last-child {text-align:left}
}
@media (max-width:720px) {
  .top {min-height:60px;gap:10px}
  .version,.snapshot,kbd {display:none}
  #theme {margin-left:auto}
  .meta {font-size:13px}
  dd {font-size:clamp(17px,5vw,25px)}
  dt {font-size:12px}
  dl div {padding:0 10px}
  dl div:first-child {flex:1.35}
  #kinds {gap:2px}
  #kinds button {font-size:12px;gap:5px;padding:3px 6px}
  .tools {margin-top:22px}
  #risk {width:100%}
  #risk button {flex:1;justify-content:center;min-height:34px;padding:0 4px}
  .query {min-width:155px}
  select {padding:0 5px;max-width:35%}
  #shortlist {display:grid;grid-template-columns:1fr auto auto;gap:3px 10px;font-size:12px;padding:7px 10px}
  #tally {grid-row:1;grid-column:1/-1}
  #open {padding:5px 8px}
  .batch {gap:6px}
  .pick {width:28px}
  .pick+.finding {padding-left:9px}
  #commands {padding:16px}
  #steps .detail-top {flex-wrap:wrap}
  .clipboard {font-size:12px;min-height:66px}
  #list,.finding,.pick input {scroll-margin-top:102px}
  .finding {padding:15px 12px;gap:8px}
  .description strong {white-space:normal;overflow-wrap:anywhere;font-size:14px}
  .description code {font-size:12px}
  .size {font-size:12px}
  .badge {font-size:11px;padding:3px 6px}
  #detail {padding:16px}
  #pages {padding:12px;gap:9px}
  .command {padding:8px;gap:7px}
}
`
