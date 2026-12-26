export const styles = String.raw`
:root{color-scheme:dark;--bg:#0d1212;--pane:#121a19;--line:#2c3936;--ink:#f4f2e9;--soft:#a4b4af;--green:#55e3ae;--mint:#1c382f;--gold:#ffcc84;--mono:ui-monospace,"Cascadia Mono",Consolas,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,sans-serif}
main{width:min(1210px,93%);margin:auto}button,input{font:inherit;color:inherit;background:none;border:0}button{cursor:pointer}button:disabled{opacity:.36;cursor:default}
button:not(:disabled):hover{background:var(--mint)}button:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid var(--green);outline-offset:-2px}
header,.brand,footer,.hero,.controls,.top,.pages,.chipline,.pair{display:flex;align-items:center;justify-content:space-between;gap:14px}
header{height:79px;border-bottom:1px solid var(--line);font-size:13px;color:var(--soft)}.brand span{font:12px var(--mono)}.brand svg{width:205px;height:auto}
.hero{padding:34px 0 29px}.hero>div{min-width:0}.symbol{flex-shrink:0;color:var(--green);margin-right:15px}
h1,h2,h3,p{margin:0;overflow-wrap:anywhere}h1{font-size:clamp(34px,4.2vw,58px);letter-spacing:-.05em;line-height:1.13;font-weight:650}
.kicker,.sub{color:var(--green);font:700 12px var(--mono);letter-spacing:.11em;text-transform:uppercase;margin-bottom:12px}
.intro{color:var(--soft);margin-top:10px;font-size:16px;max-width:720px}
.metrics{border:1px solid var(--line);background:var(--pane);border-radius:15px;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));overflow:hidden}
.metrics>div{padding:19px 24px;border-left:1px solid var(--line)}.metrics>div:first-child{border:0}.metrics span,small{display:block;color:var(--soft);font-size:13px}
.metrics strong{font-weight:620;font-size:clamp(22px,2.4vw,36px);line-height:1.4;letter-spacing:-.04em;font-variant-numeric:tabular-nums}.metrics>div:nth-child(3) strong{color:var(--green)}
.warn{margin-top:18px;border:1px solid var(--line);border-radius:10px;padding:12px 16px;color:var(--gold);font-size:14px;overflow-wrap:anywhere}.warn ul{max-height:185px;overflow:auto;color:var(--soft);padding-left:20px}summary{cursor:pointer}
.controls{margin:26px 0 14px;flex-wrap:wrap}#filters{display:flex;gap:6px;flex-wrap:wrap}
#filters button{padding:9px 14px;color:var(--soft);border:1px solid transparent;font-size:14px;border-radius:8px;font-weight:600}
#filters button[aria-pressed=true]{color:var(--green);border-color:var(--line);background:var(--mint)}
label{display:flex;align-items:center;width:clamp(240px,27%,330px);border:1px solid var(--line);background:var(--pane);border-radius:9px;padding:5px 12px;color:var(--soft)}
label span{font:24px/1 var(--mono)}input{display:block;min-width:0;width:100%;padding:5px 8px;color:var(--ink);font-size:14px}input::placeholder{color:var(--soft)}
kbd{font:12px var(--mono);border:1px solid var(--line);border-radius:5px;padding:2px 6px}
.desk{border:1px solid var(--line);border-radius:14px;display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,1fr);background:var(--pane);overflow:hidden}
.inventory{border-right:1px solid var(--line);min-width:0}.top,.pages{padding:12px 20px;font-size:13px;color:var(--soft)}.top button{color:var(--green);border-radius:5px;padding:4px 8px;font-size:13px}
#items{max-height:510px;min-height:320px;overflow:auto;scrollbar-color:var(--line) transparent}.item{display:flex;align-items:center;gap:14px;width:100%;text-align:left;padding:12px 20px;border-top:1px solid var(--line);border-left:3px solid transparent;min-height:60px}
.item[aria-current=true]{border-left-color:var(--green);background:var(--mint)}.item>span:nth-child(2){min-width:0;flex:1}
.file,.dir{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.file{font:600 14px/1.55 var(--mono)}.dir{color:var(--soft);font:12px/1.5 var(--mono)}
.bytes{font:13px var(--mono);color:var(--soft)}.dot{width:8px;height:8px;border-radius:50%;background:var(--soft);flex-shrink:0}
.isolated,.exclude,.export{color:var(--green)}.entry,.review,.unresolved{color:var(--gold)}.dot.isolated,.dot.exclude,.dot.export,.dot.entry,.dot.review,.dot.unresolved{background:currentColor}
.pages{border-top:1px solid var(--line)}.pages button{width:38px;height:32px;border:1px solid var(--line);border-radius:7px;font:18px var(--mono);color:var(--ink)}
aside{padding:26px 30px;overflow:auto;max-height:640px;scrollbar-color:var(--line) transparent}aside:focus{outline:none}aside h2{font-size:25px;line-height:1.25;letter-spacing:-.03em}
aside .path,.empty{color:var(--soft);font:13px/1.65 var(--mono);margin-top:9px}aside h3{margin:20px 0 10px;display:flex;gap:10px;align-items:center;font-size:14px;font-weight:650}aside .copy{margin:13px 0;color:var(--soft);font-size:14px}aside hr{border:0;border-top:1px solid var(--line);margin:18px 0}
.chipline{margin-bottom:14px;font:600 12px var(--mono);text-transform:uppercase;letter-spacing:.06em}.chipline .bytes{font-weight:400;text-transform:none;letter-spacing:0}
.link{display:block;width:100%;padding:8px 10px;font:13px/1.5 var(--mono);overflow-wrap:anywhere;text-align:left;border-radius:6px;color:var(--ink)}
.link span{display:block;color:var(--soft);font-size:12px}.trail{border-left:2px solid var(--line);margin-left:5px;padding-left:13px}.trail .link{position:relative}
.trail .link::before{content:"";position:absolute;background:var(--green);border:3px solid var(--pane);width:7px;height:7px;border-radius:50%;left:-20.5px;top:14px}
.pair{padding:12px 0;border-bottom:1px solid var(--line);font-size:14px;color:var(--soft);overflow-wrap:anywhere}.pair strong{color:var(--ink);font:14px var(--mono);text-align:right}
.empty{padding:35px 20px}.reset{margin:0 20px 20px;color:var(--green);padding:8px;border:1px solid var(--line);border-radius:8px}.more{color:var(--green);padding:7px 10px;font-size:13px;border-radius:8px}
footer{padding:18px 2px 38px;color:var(--soft);font-size:12px;flex-wrap:wrap}footer span{overflow-wrap:anywhere}
@media(prefers-color-scheme:light){:root{color-scheme:light;--bg:#f4f7f5;--pane:#fff;--line:#d6e2dc;--ink:#10231d;--soft:#526760;--green:#087550;--mint:#e0f6ea;--gold:#90601c}}
@media(max-width:850px){.symbol{width:82px;height:auto}.metrics>div{padding:15px}.desk{grid-template-columns:1fr}.inventory{border-right:none;border-bottom:1px solid var(--line)}#items{min-height:100px;max-height:310px}aside{max-height:520px;padding:22px}label{width:100%}.controls{gap:10px}.brand svg{width:180px}}
@media(max-width:590px){header{height:62px}header b,.symbol{display:none}.brand{width:100%}.hero{padding:24px 2px}.intro{font-size:14px}.metrics{grid-template-columns:1fr 1fr}.metrics>div:nth-child(odd){border-left:0}.metrics>div:nth-child(n+3){border-top:1px solid var(--line)}.metrics small{font-size:12px}#filters button{font-size:13px;padding:7px}#filters{gap:1px}.item{padding:10px 12px;gap:9px}.file{font-size:13px}.bytes{font-size:12px}aside{padding:18px}aside h2{font-size:22px}.controls{margin-top:17px}}
`
