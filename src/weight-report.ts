import { hash } from 'node:crypto'
import { budgetLabels, type BudgetResult } from './budget.js'
import { clean, size } from './display.js'
import { VERSION } from './engine.js'
import { escape, wordmark } from './html.js'
import type { BuildWeight, compareBuilds } from './weight.js'

const number = (value: number) => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid build measurement.')
  return value.toLocaleString('en-US')
}
const files = (count: number) => number(count) + (count === 1 ? ' file' : ' files')

function pathLabel(input: string) {
  const path = clean(input)
  // weigh returns only relative paths. Also guard direct callers on either platform.
  if (/^(?:[/\\]|[a-z]:|file:)/i.test(path.trimStart()) || /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(path))
    return '[path omitted]'
  return escape(path)
}

function amount(value: number, count = false) {
  const exact = number(value)
  return count ? exact : `<span title="${exact} ${value === 1 ? 'byte' : 'bytes'}">${size(value)}</span>`
}

function delta(value: number, count = false) {
  const tone = value < 0 ? 'down' : value > 0 ? 'up' : 'same'
  const sign = value < 0 ? '−' : value > 0 ? '+' : ''
  return `<span class="delta ${tone}">${sign}${amount(Math.abs(value), count)}</span>`
}

function total(label: string, value: number, diff?: number, count = false) {
  return `<div><dt>${label}</dt><dd>${amount(value, count)}</dd>${
    diff === undefined
      ? ''
      : `<dd class="comparison">${delta(diff, count)} <span>from ${amount(value - diff, count)}</span></dd>`
  }</div>`
}

function constraints(budget: BudgetResult) {
  const { ok, violations, checks } = budget
  const status = ok ? 'Budget passed' : 'Budget exceeded'
  const summary = number(checks) + (checks === 1 ? ' limit' : ' limits')
  const failed = checks === 1 ? summary : number(violations.length) + ' of ' + summary
  const text = ok ? summary + ' checked' : failed + ' exceeded'
  return `<section class="notice ${ok ? 'pass' : 'fail'}" aria-labelledby="outcome">
    <div class="heading"><h2 id="outcome">${status}</h2><p>${text}</p></div>
    ${violations
      .map(({ metric, kind, path, actual, limit, over }) => {
        const exact = (value: number) => number(value) + (metric === 'files' ? '' : ' B')
        return `<div class="violation">
        <div><strong>${kind ? escape(kind) + ' · ' : ''}${escape(budgetLabels[metric])}</strong>
        ${path ? `<code>${pathLabel(path)}</code>` : ''}</div>
        <span>${exact(actual)} measured · ${exact(limit)} allowed</span>
        <strong>+${exact(over)}</strong>
      </div>`
      })
      .join('')}
  </section>`
}

function bar(value: number, maximum: number) {
  const pct = maximum ? Math.min(100, (100 * value) / maximum) : 0
  const label =
    pct > 0 && pct < 0.1 ? '&lt;0.1' : pct > 99.9 && pct < 100 ? '&gt;99.9' : Number(pct.toFixed(1))
  return `<div class="bar"><svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
    <rect width="${pct.toFixed(5)}" height="8"/></svg>${label}%</div>`
}

type Weight = Pick<BuildWeight, 'bytes' | 'gzipBytes'>

function row(label: string, item: Weight, maximum: number, diff?: Weight) {
  const cell = (name: string, value: number, change?: number) =>
    `<td><span class="mobile">${name} </span>${amount(value)}${change === undefined ? '' : delta(change)}</td>`
  return `<tr><th scope="row">${label}</th><td>${bar(item.bytes, maximum)}</td>
    ${cell('Raw', item.bytes, diff?.bytes)}
    ${item.gzipBytes === undefined ? '' : cell('Gzip', item.gzipBytes, diff?.gzipBytes)}</tr>`
}

function table(id: string, title: string, label: string, scale: string, gzip: boolean, rows: string) {
  return `<section aria-labelledby="${id}">
    <div class="heading"><h2 id="${id}">${title}</h2><p class="mobile">${scale}</p></div>
    <table aria-labelledby="${id}">
      <thead><tr><th scope="col">${label}</th><th scope="col">${scale}</th>
      <th scope="col">Raw</th>${gzip ? '<th scope="col">Gzip</th>' : ''}</tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </section>`
}

function copies(items: BuildWeight['duplicates']) {
  if (!items.length) return ''
  return `<section aria-labelledby="duplicates">
    <div class="heading"><h2 id="duplicates">Identical files</h2>
    <p>${number(items.length)} ${items.length === 1 ? 'copy' : 'copies'}</p></div>
    <table class="copies" aria-labelledby="duplicates">
      <thead><tr><th scope="col">Copy</th><th scope="col">First match</th><th scope="col">Raw</th></tr></thead>
      <tbody>${items
        .map(
          ({ path, original, bytes }) => `<tr>
        <th scope="row"><code>${pathLabel(path)}</code></th>
        <td><span class="mobile">First match </span><code>${pathLabel(original)}</code></td>
        <td>${amount(bytes)}</td></tr>`,
        )
        .join('')}</tbody>
    </table>
    <p class="note">Identical files can still require distinct URLs. Check references before removing copies.</p>
  </section>`
}

/** A portable, script-free view of the same measurements sent to the CLI. */
export function weightReport(
  result: BuildWeight,
  change?: ReturnType<typeof compareBuilds>,
  budget?: BudgetResult,
): string {
  const gzip = result.gzipBytes !== undefined
  const totals = [
    total('Raw size', result.bytes, change?.bytes),
    result.gzipBytes === undefined ? '' : total('Gzip size', result.gzipBytes, change?.gzipBytes),
    total('Files', result.files, change?.files, true),
    total('Duplicate bytes', result.duplicateBytes, change?.duplicateBytes),
  ]
  const diffs = new Map(change?.groups.map((item) => [item.kind, item]))
  const kinds = result.groups.map((group) => {
    const label = escape(group.kind) + '<small>' + files(group.files) + '</small>'
    const diff = diffs.get(group.kind)
    diffs.delete(group.kind)
    return row(label, group, result.bytes, diff)
  })
  for (const [kind, diff] of diffs) {
    const label = escape(kind) + '<small>Removed</small>'
    kinds.push(row(label, { bytes: 0, gzipBytes: gzip ? 0 : undefined }, result.bytes, diff))
  }
  const largest = result.largest.map((item) =>
    row('<code>' + pathLabel(item.path) + '</code>', item, result.largest[0].bytes),
  )
  const policy = `default-src 'none'; style-src 'sha256-${hash('sha256', style, 'base64')}'; base-uri 'none'; form-action 'none'`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Build weight · Shrink Anything</title>
<style>${style}</style>
</head>
<body>
<header><div class="wrap">${wordmark}<span>v${escape(VERSION)}</span></div></header>
<main class="wrap">
  <div class="heading"><h1>Build weight</h1>${change ? '<p>Changes from the previous build</p>' : ''}</div>
  <dl${gzip ? '' : ' class="raw"'}>${totals.join('')}</dl>
  ${budget ? constraints(budget) : ''}
  ${result.files === 0 ? '<p class="empty">No files in this build.</p>' : ''}
  ${kinds.length ? table('kinds', 'By kind', 'Kind', 'Share of raw size', gzip, kinds.join('')) : ''}
  ${largest.length ? table('largest', 'Largest files', 'File', 'Relative to largest', gzip, largest.join('')) : ''}
  ${copies(result.duplicates)}
  <footer>${gzip ? 'Gzip sizes include a separate level-6 stream for each file. ' : ''}Sizes include duplicate copies.</footer>
</main>
</body>
</html>`
}

const style = `
:root {
  color-scheme:light;
  --bg:#f3f0e7;--panel:#fffef9;--ink:#111413;--green:#007954;--mute:#59625d;
  --line:#d6d7cd;--soft:#efefe8;--selected:#e2f5eb;--amber:#884f10;--amber-bg:#faebd1;
  --mono:ui-monospace,"SFMono-Regular",Consolas,"Liberation Mono",monospace;
}
@media screen and (prefers-color-scheme:dark) {
  :root {
    color-scheme:dark;
    --bg:#111413;--panel:#1b201e;--ink:#f3f0e7;--green:#49e7ad;--mute:#a6b0a9;
    --line:#343c37;--soft:#272e2a;--selected:#173c31;--amber:#f7c37a;--amber-bg:#3e3020;
  }
}
* {box-sizing:border-box}
body {margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;font-variant-numeric:tabular-nums}
.wrap {width:min(1120px,92%);margin-inline:auto}
header {border-bottom:1px solid var(--line)}
header .wrap {display:flex;align-items:center;min-height:74px;gap:14px;color:var(--mute);font:12px var(--mono)}
header svg {width:226px;max-width:65%;height:auto}
h1,h2,p,dl,dd {margin:0}
h1 {font-size:clamp(30px,3vw,42px);line-height:1.15;letter-spacing:-.045em}
h2 {font-size:20px;letter-spacing:-.025em}
.heading {display:flex;align-items:baseline;justify-content:space-between;gap:4px 16px;flex-wrap:wrap}
main>.heading {margin:36px 0 20px}
p,dt,footer,small,.comparison,thead,.bar,.mobile {color:var(--mute)}
dl {display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:1px;border:1px solid var(--line);border-radius:14px;overflow:hidden;background:var(--line)}
dl div {padding:20px 24px;background:var(--panel);overflow-wrap:anywhere}
dt {font-size:13px;font-weight:550}
dd {font-size:clamp(24px,2.4vw,32px);font-weight:650;letter-spacing:-.04em}
.comparison {display:flex;gap:4px 8px;align-items:baseline;flex-wrap:wrap;font-size:13px;font-weight:400;letter-spacing:0;margin-top:3px}
.delta {display:block;font-weight:600;font-size:13px}
.down,.pass {color:var(--green)}
.up,.fail {color:var(--amber)}
.same {color:var(--mute)}
.notice,.empty {margin-top:20px;padding:14px 22px;border-radius:12px;background:var(--selected)}
.fail {background:var(--amber-bg)}
.notice p {color:inherit}
.notice h2 {font-size:17px}
.violation {display:grid;grid-template-columns:1fr auto auto;gap:4px 24px;align-items:baseline;margin-top:12px;padding-top:12px;border-top:1px solid color-mix(in srgb,currentColor 20%,transparent)}
.violation code {display:block}
.empty {background:var(--panel)}
section {margin-top:32px}
table {width:100%;margin-top:10px;border:1px solid var(--line);border-radius:12px;border-spacing:0;overflow:hidden;background:var(--panel)}
th,td {padding:13px 22px;text-align:right;vertical-align:middle;overflow-wrap:anywhere}
thead {font-size:13px;background:var(--soft)}
thead th {padding-block:10px}
th {font-weight:600}
th:first-child,th:nth-child(2),.copies td:nth-child(2) {text-align:left}
th:first-child {width:36%}
th:nth-child(2) {width:31%}
.copies th:first-child,.copies th:nth-child(2) {width:42%}
tbody th,td {border-top:1px solid var(--line)}
small {display:block;font-size:13px;font-weight:400}
code {font:13px/1.45 var(--mono);unicode-bidi:isolate;overflow-wrap:anywhere}
.bar {display:flex;align-items:center;gap:10px;justify-content:space-between;font-size:13px}
.bar svg {width:calc(100% - 60px);height:8px;display:block;background:var(--soft);border-radius:4px;fill:var(--green)}
.mobile {display:none}
.note,footer {font-size:13px}
.note {margin-top:10px}
footer {margin:32px 0;padding-top:16px;border-top:1px solid var(--line)}
@media(max-width:980px) {
  dl {grid-template-columns:repeat(2,minmax(0,1fr))}
  th,td {padding-inline:14px}
}
@media(min-width:701px) and (max-width:980px) {
  dl.raw {grid-template-columns:repeat(3,minmax(0,1fr))}
}
@media(max-width:700px) {
  header .wrap {min-height:60px}
  main>.heading {margin:24px 0 14px}
  dl div,.notice {padding:14px}
  dl.raw div:last-child {grid-column:1/-1}
  .violation {grid-template-columns:1fr;gap:4px}
  .violation :last-child {overflow-wrap:anywhere}
  .comparison {display:block}
  table,tbody,tbody th,td {display:block;width:100%}
  thead {position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
  tbody tr {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;padding:14px}
  tbody tr+tr {border-top:1px solid var(--line)}
  tbody th,td {padding:0;text-align:left;border:0}
  tbody th:first-child,td:nth-child(2),.copies th:first-child {width:auto;grid-column:1/-1}
  small {display:inline;margin-left:10px}
  .mobile {display:inline;font-size:13px}
}
@media print {
  body {background:white}
  .wrap {width:100%}
  h2,.heading {break-after:avoid}
  tr,dl,.violation {break-inside:avoid}
  .bar svg {print-color-adjust:exact}
}
`
