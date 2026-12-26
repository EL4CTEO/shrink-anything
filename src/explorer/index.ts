import { hash } from 'node:crypto'
import { clean, size } from '../display.js'
import { VERSION } from '../engine.js'
import type { GraphReport } from '../graph/index.js'
import { escape, wordmark } from '../html.js'
import type { PackReport } from '../pack/index.js'
import { viewer } from './viewer.js'
import { styles } from './styles.js'

const number = (value: number) => value.toLocaleString('en-US')
const integrity = (text: string) => "'sha256-" + hash('sha256', text, 'base64') + "'"
const percent = (n: number, d: number) => (d ? ((100 * n) / d).toFixed(1) : '0') + '%'
type Metric = [string, string, string]

function page(
  title: string,
  project: string,
  intro: string,
  metrics: Metric[],
  data: object,
  warnings: string[],
  footer: string,
) {
  const values = JSON.stringify(data, (_, item) => (typeof item === 'string' ? clean(item) : item)).replace(
    /[<>&\u2028\u2029]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
  const policy = `default-src 'none'; script-src ${integrity(viewer)}; style-src ${integrity(styles)}; base-uri 'none'; form-action 'none'; object-src 'none'`
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<title>${escape(project)} · ${title} · Shrink Anything</title><style>${styles}</style></head>
<body><main>
<header><div class="brand">${wordmark}<span>v${VERSION}</span></div><b>${title}</b></header>
<section class="hero"><div><p class="kicker">${title}</p><h1>${escape(project)}</h1><p class="intro">${intro}</p></div>
<svg class="symbol" width="125" height="102" viewBox="0 0 125 102" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><g transform="skewX(-13) translate(24 0)">
<path d="M92 2H11L1 12V48H23V24H92ZM1 100H82L92 90V54H70V78H1Z"/><path opacity=".5" d="M92 13H16L12 17V48M1 89H77L81 85V54"/><path fill="currentColor" d="M35 40H57V62H35Z"/></g></svg></section>
<div class="metrics">${metrics.map(([label, value, note]) => `<div><span>${escape(label)}</span><strong>${escape(value)}</strong><small>${escape(note)}</small></div>`).join('')}</div>
${warnings.length ? `<details class="warn"><summary>${number(warnings.length)} warning${warnings.length === 1 ? '' : 's'} · Review before acting</summary><ul>${warnings.map((w) => '<li>' + escape(w) + '</li>').join('')}</ul></details>` : ''}
<div class="controls"><div id="filters" role="group" aria-label="Filter"></div>
<label><span aria-hidden="true">⌕</span><input id="query" type="search" aria-label="Search paths" placeholder="Find a path…" autocomplete="off" spellcheck="false"><kbd>/</kbd></label></div>
<section class="desk">
<div class="inventory">
<div class="top"><strong id="count" aria-live="polite"></strong><button id="order" type="button" title="Change sort order"></button></div>
<div id="items" aria-label="Files"></div>
<div class="pages"><button id="prev" type="button" aria-label="Previous page">←</button><span id="page"></span><button id="next" type="button" aria-label="Next page">→</button></div>
</div>
<aside aria-label="Selection" id="detail" tabindex="-1"></aside>
</section>
<noscript>Open this report with JavaScript enabled to search and inspect files.</noscript>
<footer><span>${footer}</span><span>Offline report · Shrink Anything ${VERSION}</span></footer>
</main><script type="application/json" id="payload">${values}</script><script>${viewer}</script></body></html>\n`
}

export function graphPage(project: string, graph: GraphReport, focus?: string) {
  const { modules, reachable, roots, edges, groups, warnings } = graph
  const files = groups.reduce((s, g) => s + g.paths.length, 0)
  const bytes = groups.reduce((s, g) => s + g.bytes, 0)
  return page(
    'Module graph',
    project,
    'Follow a module back to an entry point or inspect a group with no known caller.',
    [
      ['Modules', number(modules), number(edges.length) + ' internal links'],
      ['Reachable', number(reachable), number(roots.length) + ' known roots'],
      ['Isolated', number(files), number(groups.length) + ' groups · ' + size(bytes)],
      ['Exports', number(graph.exports.length), 'Proposed changes'],
    ],
    { kind: 'graph', focus, nodes: graph.nodes, edges, groups, exports: graph.exports },
    warnings,
    'Static reachability. Verify entry points and dynamic loading before removal.',
  )
}

export function packPage(report: PackReport) {
  const { name, version, before, after, saved, files, warnings, status, npmVersion } = report
  const note =
    status === 'proposed'
      ? 'Compare both npm archives and inspect every proposed exclusion.'
      : status === 'blocked'
        ? 'No packaging patch could be validated. Inspect the warnings below.'
        : 'No files were excluded. Review the current package and optional categories.'
  return page(
    'Package explorer',
    name + '@' + version,
    note,
    [
      ['Current .tgz', size(before.gzipBytes), number(before.files) + ' files'],
      ['Proposed .tgz', size(after.gzipBytes), number(after.files) + ' files'],
      ['Download saved', percent(saved.gzipBytes, before.gzipBytes), size(saved.gzipBytes) + ' compressed'],
      ['Unpacked saved', size(saved.bytes), number(saved.files) + ' fewer files'],
    ],
    { kind: 'pack', files },
    warnings,
    'Measured with npm ' + escape(npmVersion) + ' offline. Scripts disabled. Original package unchanged.',
  )
}
