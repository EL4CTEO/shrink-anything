export const artwork = `<svg class="art" viewBox="0 0 220 140" aria-hidden="true" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="1.7">
  <path d="M22 84 110 43 198 84 110 125Z" opacity=".38"/>
  <path d="M22 64 110 23 198 64 110 105Z" fill="var(--pane)" opacity=".8"/>
  <path d="M22 44 110 3 198 44 110 85Z" fill="var(--mint)"/>
  <path d="M22 44V84M198 44V84M110 85V125M9 49 35 37M183 91 211 78" stroke-dasharray="2 4" opacity=".5"/>
  <g transform="matrix(.96 -.445 .885 .415 60 41)" stroke="none" fill="currentColor">
    <path d="M6 5H44V17H14V38H6L0 32V11Z M38 59H0V47H30V26H38L44 32V53Z"/>
    <path d="M18 26H26V38H18Z" fill="var(--ink)"/>
  </g>
</svg>`

export const controls = String.raw`
(() => {
  const button = document.getElementById('theme');
  button.hidden = false;
  button.addEventListener('click', () => {
    const root = document.documentElement;
    root.dataset.theme = getComputedStyle(root).colorScheme === 'light' ? 'dark' : 'light';
  });

  const input = document.getElementById('query');
  if (!input) return;
  input.parentElement.hidden = false;
  const groups = Array.from(document.querySelectorAll('.group'), section => ({
    section,
    name: section.querySelector('h3').textContent.toLowerCase(),
    total: section.querySelector('.group-head span').textContent,
    counter: section.querySelector('.group-head span'),
    rows: Array.from(section.querySelectorAll('li'), li => [li, li.textContent.toLowerCase()])
  }));
  function filter() {
    const q = input.value.toLowerCase().trim();
    let matches = 0;
    for (const {section, name, rows, total, counter} of groups) {
      let count = 0;
      for (const [li, label] of rows) {
        li.hidden = !name.includes(q) && !label.includes(q);
        if (!li.hidden) count++;
      }
      section.hidden = !count;
      counter.textContent = count === rows.length ? total : count + ' of ' + total;
      matches += count;
    }
    document.getElementById('empty').hidden = matches > 0;
  }
  input.addEventListener('input', filter);
  document.getElementById('clear').addEventListener('click', () => {
    input.value = '';
    filter();
    input.focus();
  });
  document.addEventListener('keydown', event => {
    if (event.key === '/' && event.target !== input && !event.altKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      input.focus();
    }
  });
})();`

const light =
  'color-scheme:light;--bg:#f4f7f5;--pane:#fff;--line:#d6e2dc;--ink:#10231d;--soft:#516961;--green:#06734e;--mint:#e0f6ea;--gold:#80561a;--red:#a63836;--bar:#8ba39a;--track:#dfece7'
export const sheet = String.raw`
:root{color-scheme:dark;--bg:#0d1212;--pane:#121a19;--line:#2c3936;--ink:#f4f2e9;--soft:#a4b4af;--green:#55e3ae;--mint:#1c382f;--gold:#ffcc84;--red:#ff978b;--bar:#647d74;--track:#233b34;--mono:ui-monospace,"Cascadia Mono",Consolas,monospace;--pad:clamp(18px,2.1vw,30px)}
@media(prefers-color-scheme:light){:root:not([data-theme=dark]){${light}}}
:root[data-theme=light]{${light}}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;color:var(--ink);background:var(--bg);font:15px/1.5 system-ui,-apple-system,sans-serif;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
main{width:min(1210px,93%);margin:auto}
h1,h2,h3,p,ul{margin:0}
h1{font-size:clamp(34px,4.2vw,58px);letter-spacing:-.05em;line-height:1.13;font-weight:650}
h2{font-size:20px;letter-spacing:-.035em;font-weight:650}
code,kbd{font:13px/1.5 var(--mono)}
button,input{font:inherit;color:inherit;background:none;border:0}
button,summary{cursor:pointer}
button:hover{color:var(--green)}
:focus-visible{outline:2px solid var(--green);outline-offset:3px}
header,.brand,.utilities,.hero,.meta,.gain,.summary,footer,.group-head,.location,.group-tools{display:flex;align-items:center;gap:14px}
header,.hero,.summary,footer,.group-tools,.location{justify-content:space-between}
header{height:79px;border-bottom:1px solid var(--line);font-size:13px;color:var(--soft)}
.brand svg{width:205px;height:auto}
.brand span{font:12px var(--mono)}
#theme{border:1px solid var(--line);border-radius:50%;width:36px;height:36px;display:grid;place-items:center}
#theme svg{width:20px;height:20px}
.hero{padding:26px 0}
.art{flex-shrink:0;width:clamp(164px,17vw,224px);color:var(--green);margin-right:16px}
.kicker,.metric h2,.run h3{font:700 12px/1.4 var(--mono);letter-spacing:.1em;text-transform:uppercase}
.kicker{color:var(--green);margin-bottom:10px}
.meta{color:var(--soft);font-size:14px;margin-top:15px;flex-wrap:wrap;row-gap:8px}
.meta code{color:var(--ink)}
.badge{font-size:13px;color:var(--gold);font-weight:600}
.verified{color:var(--green);padding:4px 11px;background:var(--mint);border-radius:6px}
.failed,.failed b{color:var(--red)}
.unchanged{color:var(--soft)}
.frame,.warnings{border:1px solid var(--line);background:var(--pane);border-radius:15px;min-width:0}
.comparison{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}
.metric,.audit,.notice{padding:var(--pad)}
.metric+.metric{border-left:1px solid var(--line)}
.metric h2,.run h3{color:var(--soft)}
.gain{margin:8px 0 21px;align-items:baseline;flex-wrap:wrap;row-gap:3px}
.gain strong{color:var(--green);font-weight:640;font-size:clamp(34px,4vw,54px);letter-spacing:-.055em;line-height:1.15}
.gain span{font-size:16px;font-weight:530;letter-spacing:-.02em}
.bar{display:grid;align-items:center;grid-template-columns:48px minmax(0,1fr) 110px;gap:12px;color:var(--soft);font-size:14px}
.bar:last-child{margin-top:11px}
.bar b{font:14px var(--mono);text-align:right;color:var(--ink)}
.bar svg{height:12px;width:100%;border-radius:3px;color:var(--bar)}
.bar:last-child svg{color:var(--green)}
.summary{grid-column:1/-1;border-top:1px solid var(--line);padding:15px var(--pad);color:var(--soft);font-size:14px;flex-wrap:wrap;row-gap:6px}
.summary b{color:var(--ink);font-weight:600}
.notice p,.changes p,.audit p{font-size:14px;color:var(--soft);margin-top:7px}
.warnings{padding:15px var(--pad);margin-top:18px;color:var(--gold)}
.warnings ul{margin-top:9px;padding-left:18px;color:var(--soft)}
.evidence{margin-top:20px;display:grid;grid-template-columns:minmax(0,1.3fr) minmax(405px,1fr);gap:20px;align-items:start}
.group-tools{padding:20px var(--pad);flex-wrap:wrap}
label{display:flex;width:min(100%,235px);align-items:center;border-radius:8px;border:1px solid var(--line);padding:7px 10px;gap:4px;color:var(--soft)}
input{padding:0;min-width:0;flex:1;font-size:14px;color:var(--ink)}
input::placeholder{color:var(--soft)}
kbd{font-size:12px;line-height:18px;border:1px solid var(--line);border-radius:4px;padding:0 5px}
.group{border-top:1px solid var(--line)}
.group-head{padding:12px var(--pad);background:var(--bg);font-size:13px;color:var(--soft)}
.group h3{color:var(--ink);font:600 16px var(--mono)}
.group-head b{margin-left:auto;font-weight:600}
.group-head b.good,.audit .match,.passed b,#clear{color:var(--green)}
.group ul{list-style:none;padding:0}
.group li{padding:17px var(--pad);border-top:1px solid var(--line)}
.group li code{font-size:14px}
.location{flex-wrap:wrap;row-gap:6px}
.location span,.location small{color:var(--soft);font:13px var(--mono)}
.tokens{display:flex;gap:6px;flex-wrap:wrap;margin-top:9px}
.tokens code{padding:3px 8px;background:var(--bg);border-radius:5px;color:var(--soft);font-size:13px!important}
.changes .empty{padding:0 var(--pad) var(--pad)}
.audit{padding-top:22px}
.audit .match{margin-top:5px;font-weight:540}
.legend,.check summary{display:grid;grid-template-columns:1.15fr 1fr 1fr;gap:5px;align-items:center;font-size:14px}
.legend{color:var(--soft);font-size:13px;margin:20px 0 9px}
.legend span:last-child,.check summary code{text-align:right}
.run{border-top:1px solid var(--line);padding:15px 0 10px}
.run h3{font-size:11px;margin:0 0 6px}
.legend,.check summary{position:relative;padding-right:17px}
.check summary{list-style:none;padding-block:6px}
.check summary::after{content:'';position:absolute;right:2px;top:calc(50% - 5px);width:6px;height:6px;border:solid var(--soft);border-width:0 1.5px 1.5px 0;transform:rotate(45deg)}
.check[open] summary::after{transform:rotate(225deg);top:calc(50% - 2px)}
.check summary::-webkit-details-marker{display:none}
.check summary:hover code,.check[open] summary code{color:var(--green)}
.check summary b{display:inline-block;width:15px}
.check code,.plan code{color:var(--soft);font-size:12px}
.check div{background:var(--bg);padding:8px 13px 15px;border-radius:7px;margin:4px 0 10px}
.audit .caution{color:var(--gold);margin:0 0 14px}
.plan{font-size:14px;border-top:1px solid var(--line);padding-top:15px}
.plan summary{color:var(--soft)}
footer{color:var(--soft);padding:17px 0 35px;font-size:12px;flex-wrap:wrap}
@media(max-width:940px){.evidence{grid-template-columns:1fr}.group-tools{padding:var(--pad)}.bar{gap:7px}.gain{column-gap:9px}.gain span{font-size:14px}}
@media(max-width:720px){.art{display:none}.comparison{grid-template-columns:1fr}.metric+.metric{border-left:0;border-top:1px solid var(--line)}.summary{justify-content:start;column-gap:20px}.hero{padding:21px 0}.brand svg{width:180px}.brand{gap:9px}.gain{margin:6px 0 17px}.meta{font-size:13px}}
@media(max-width:515px){header{height:65px}.utilities span{display:none}.meta{column-gap:10px}.bar{grid-template-columns:44px minmax(0,1fr) 93px;font-size:13px}.bar b{font-size:12px}.bar svg{height:10px}.summary{display:grid;gap:4px;font-size:13px}.evidence{margin-top:14px;gap:14px}.group-tools{gap:10px}label{width:100%}.check summary{font-size:13px}.check summary code{font-size:11px}.check summary b{width:11px}.legend,.check summary{grid-template-columns:1.15fr .96fr 1fr}.group-head{gap:10px}.group h3{font-size:14px}footer{gap:5px}}
@media print{:root{${light}}.art,.utilities,label{display:none}main{width:100%}.frame,.group li{break-inside:avoid}.bar svg{print-color-adjust:exact}}
`
