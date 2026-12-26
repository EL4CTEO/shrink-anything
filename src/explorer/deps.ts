import { hash } from 'node:crypto'
import type { dependencyImpact } from '../deps/index.js'
import { size } from '../display.js'
import { VERSION, type Analysis } from '../engine.js'
import { escape, wordmark } from '../html.js'
import { dependencyData } from './deps-data.js'
import { dependencyViewer } from './deps-viewer.js'
import { styles } from './styles.js'

const number = (value: number) => value.toLocaleString('en-US')
const integrity = (text: string) => "'sha256-" + hash('sha256', text, 'base64') + "'"
const css =
  styles +
  String.raw`
.desk>*{min-width:0}.metrics>div{overflow-wrap:anywhere}.metrics strong{display:block}
#items{min-height:240px}.item{min-height:72px}.item .bytes{flex:none;font-variant-numeric:tabular-nums}
.item .known,.badge{color:var(--green)}.dot.direct{background:var(--green)}.dot.transitive{background:var(--soft)}
.top{flex-wrap:wrap;gap:6px}.top button{white-space:nowrap}progress{appearance:none;display:block;width:100%;height:4px;margin-top:8px;overflow:hidden;border:0;border-radius:4px;background:var(--line);color:var(--green)}
progress::-webkit-progress-bar{background:var(--line)}progress::-webkit-progress-value{background:var(--green)}progress::-moz-progress-bar{background:var(--green)}
aside progress{height:8px}.pair>*{min-width:0}.trail p{padding:4px 10px;font-size:13px;color:var(--soft)}
aside .back{display:none}.chipline{flex-wrap:wrap}aside .copy{margin:10px 0}
#filters button:disabled{display:none}#detail button{min-height:32px}.empty{overflow-wrap:anywhere}
@media(max-width:850px){.desk{grid-template-columns:minmax(0,1fr)}aside .back{display:block;margin-top:14px}#items{min-height:0}}
@media(max-width:590px){.metrics>div{padding:12px}.metrics strong{font-size:clamp(19px,5.6vw,24px)}.top,.pages{padding:10px}.brand{min-width:0}.brand svg{max-width:70%}#filters button{min-height:38px}.item{min-height:65px}}
`

function metric(label: string, value: string, note: string) {
  return `<div><span>${escape(label)}</span><strong>${escape(value)}</strong><small>${escape(note)}</small></div>`
}

export function depsPage(
  project: string,
  analysis: Analysis,
  impact: Awaited<ReturnType<typeof dependencyImpact>>,
): string {
  const name = escape(project.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) || 'npm project')
  const data = dependencyData(analysis, impact)
  const { groups, direct, packages, review } = data
  const source = groups.reduce((sum, item) => sum + item.bytes, 0)
  const missing = impact.unmeasured
  const measured = packages.length - missing
  const known = measured > 0 || !packages.length
  const intro = packages.length
    ? 'Explore proposed npm removals. Direct packages appear in your manifests. Transitive packages arrive through other dependencies.'
    : 'No lock-backed npm removals selected. Check scan coverage and any review items before making changes.'
  const payload = JSON.stringify(data).replace(
    /[<>&\u2028\u2029]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
  const policy = `default-src 'none'; script-src ${integrity(dependencyViewer)}; style-src ${integrity(css)}; base-uri 'none'; form-action 'none'; object-src 'none'`
  const warnings = analysis.project.warnings.length
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<title>${name} · Dependency explorer · Shrink Anything</title><style>${css}</style></head>
<body><main>
<header><div class="brand">${wordmark}<span>v${VERSION}</span></div><b>Dependency explorer</b></header>
<section class="hero"><div><p class="kicker">Dependency explorer</p><h1>${name}</h1><p class="intro">${intro}</p></div>
<svg class="symbol" width="125" height="102" viewBox="0 0 125 102" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true">
<path d="M62 2 118 29 62 56 6 29ZM6 29V72L62 100 118 72V29M62 56V100"/>
<path opacity=".6" d="M6 39 62 66 118 39M6 62 62 90 118 62"/>
<path fill="currentColor" d="M27 19 41 12 97 39 83 46Z"/><path d="M83 46V60L97 53V39"/></svg></section>
<div class="metrics">
${metric('Declarations', number(impact.declarations), number(groups.length) + ' removal group' + (groups.length === 1 ? '' : 's'))}
${metric('Package paths', number(packages.length), number(direct) + ' direct · ' + number(packages.length - direct) + ' transitive')}
${metric(missing ? 'Measured files' : 'Installed files', known ? size(impact.measuredBytes) : 'Unknown', missing ? number(measured) + ' of ' + number(packages.length) + ' paths measured' : number(impact.measuredBytes) + ' bytes')}
${metric('Manifest + lock', size(source), number(source) + ' source bytes')}
</div>
${missing ? `<p class="warn">${number(missing)} package path${missing === 1 ? ' is' : 's are'} unmeasured. The installed total is unknown. A missing, linked or mismatched installation cannot be counted as zero.</p>` : ''}
${warnings ? `<p class="warn">${number(warnings)} scan warning${warnings === 1 ? '' : 's'}. Consult the CLI for details before acting.</p>` : ''}
<div class="controls"><div id="filters" role="group" aria-label="Filter packages"></div>
<label><span aria-hidden="true">⌕</span><input id="query" type="search" aria-label="Search packages and paths" placeholder="Find a package…" autocomplete="off" spellcheck="false"><kbd>/</kbd></label></div>
<section class="desk">
<div class="inventory">
<div class="top"><strong id="count" aria-live="polite"></strong><button id="order" type="button" title="Change sort order"></button></div>
<div id="items" aria-label="Packages"></div>
<div class="pages"><button id="prev" type="button" aria-label="Previous page">←</button><span id="page"></span><button id="next" type="button" aria-label="Next page">→</button></div>
</div>
<aside aria-label="Selected package" id="detail" tabindex="-1"></aside>
</section>
<noscript>Enable JavaScript to inspect individual packages and ${number(review.length)} review items.</noscript>
<footer><span>Local regular files only. Each install is counted once. Build and download savings are unknown.</span><span>Offline report · Shrink Anything ${VERSION}</span></footer>
</main><script type="application/json" id="payload">${payload}</script><script>${dependencyViewer}</script></body></html>\n`
}
