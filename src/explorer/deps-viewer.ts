/** Fixed script covered by the offline report's CSP hash. Project data
 * reaches only text nodes. The browser never opens package paths. */
export const dependencyViewer = String.raw`
'use strict';
const byId=id=>document.getElementById(id)
const {packages,groups,review,measuredBytes}=JSON.parse(byId('payload').textContent)
const items=byId('items'), detail=byId('detail'), query=byId('query')
const number=n=>n.toLocaleString('en-US')
function size(n) {
  if(n===null) return 'Unknown'
  if(n<1024) return n+' B'
  const k=Math.min(3,Math.floor(Math.log(n)/Math.log(1024)))
  return (n/1024**k).toFixed(1)+' '+['B','KiB','MiB','GiB'][k]
}
function el(tag,cls,text) {
  const x=document.createElement(tag)
  if(cls) x.className=cls
  if(text!==undefined) x.textContent=String(text)
  return x
}
function button(cls,text,fn) {
  const b=el('button',cls,text)
  b.type='button'
  b.addEventListener('click',fn)
  return b
}
function pair(label,value) {
  const p=el('div','pair')
  p.append(el('span','',label),el('strong','',value))
  return p
}
function share(row) {
  const bar=el('progress')
  bar.max=measuredBytes
  bar.value=row.bytes
  bar.setAttribute('aria-label','Share of measured package bytes')
  return bar
}
const labels={all:'All paths',direct:'Direct',transitive:'Transitive',unknown:'Unmeasured',review:'For review'}
const rows=packages.map((p,index)=>({...p,index,kind:p.direct?'direct':'transitive'}))
for(const row of review) rows.push({...row,index:rows.length,kind:'review',bytes:null})
const pageSize=8
let filter=packages.length||!review.length?'all':'review', byName=false, page=0, selected=-1
function matches(row,key) {
  if(row.kind==='review') return key==='review'
  return key==='all'||key===row.kind||(key==='unknown'&&row.bytes===null)
}
const filters=new Map()
for(const [key,label] of Object.entries(labels)) {
  const count=rows.filter(row=>matches(row,key)).length
  if(!count && key!=='all') continue
  const b=button('',label+' '+number(count),()=>{
    filter=key
    page=0
    render()
  })
  filters.set(key,b)
  byId('filters').append(b)
}
function filtered() {
  const term=query.value.trim().toLowerCase()
  return rows.filter(r=>matches(r,filter)&&(!term||[r.name,r.path,r.version,r.id,groups[r.group]?.id]
    .some(field=>field?.toLowerCase().includes(term))))
    .sort((a,b)=>(byName?0:(b.bytes??-1)-(a.bytes??-1))||a.name.localeCompare(b.name)||a.index-b.index)
}
function jump(index) {
  query.value=''
  filter='all'
  page=Math.floor(filtered().findIndex(r=>r.index===index)/pageSize)
  render(index)
  const active=items.querySelector('[aria-current=true]')
  if(active) items.scrollTop=Math.max(0,active.offsetTop-items.offsetTop-8)
  detail.focus({preventScroll:true})
}
function link(index) {
  const row=rows[index]
  const b=button('link',row.name,()=>jump(index))
  b.append(el('span','',row.version+' · '+size(row.bytes)))
  return b
}
function show(row) {
  selected=row.index
  for(const item of items.children) item.setAttribute('aria-current',String(item.dataset.key===String(selected)))
  detail.replaceChildren()
  detail.scrollTop=0
  const reviewing=row.kind==='review'
  const tag=el('div','chipline')
  tag.append(el('span',reviewing?'review':'badge',labels[row.kind]+(reviewing?'':' package')))
  if(!reviewing) tag.append(el('span','bytes',size(row.bytes)))
  detail.append(tag,el('h2','',row.name),el('p','path',reviewing?row.path+':'+row.line:row.path))
  if(reviewing) {
    detail.append(pair('Reason',row.reason),pair('Finding',row.id),
      el('p','copy','This declaration is outside the proposed removals. Check its evidence in the CLI before changing it.'))
  } else {
    detail.append(pair('Locked version',row.version||'Unknown'),
      pair('Local regular files',row.bytes===null?'Unknown':number(row.bytes)+' bytes'))
    if(row.bytes!==null&&measuredBytes) {
      detail.append(share(row),el('p','copy',(100*row.bytes/measuredBytes).toFixed(1)+'% of measured package bytes.'))
    }
    const group=groups[row.group]
    if(row.parent>=0) {
      const trail=el('div','trail')
      const ancestors=[]
      for(let i=row.parent;i>=0;i=rows[i].parent) ancestors.push(i)
      ancestors.reverse()
      const visible=ancestors.length>5?[ancestors[0],...ancestors.slice(-3)]:ancestors
      for(const [i,index] of visible.entries()) {
        if(i===1&&visible.length<ancestors.length)
          trail.append(el('p','',number(ancestors.length-visible.length)+' intermediate packages'))
        trail.append(link(index))
      }
      trail.append(el('p','',row.name))
      detail.append(el('h3','','One dependency path'),trail)
    }
    if(group) {
      detail.append(el('h3','',group.declarations.length>1?'Remove together':'Declared in'))
      const declarations=el('div')
      const ordered=group.declarations.slice().sort((a,b)=>Number(b.install===selected)-Number(a.install===selected))
      let shown=0
      function more() {
        const batch=ordered.slice(shown,shown+5)
        for(const d of batch) {
          const label=d.manifest+':'+d.line
          if(d.install===selected) declarations.append(el('p','path',label))
          else {
            const b=button('link',d.name,()=>jump(d.install))
            b.append(el('span','',label))
            declarations.append(b)
          }
        }
        shown+=batch.length
        expand.hidden=shown>=ordered.length
      }
      const expand=button('more','Show more declarations',more)
      more()
      detail.append(declarations,expand,pair('Removal group',group.id),
        pair('Package paths in group',number(group.paths)),pair('Manifest + lock in group',number(group.bytes)+' bytes'))
      if(group.declarations.length>1)
        detail.append(el('p','copy','These declarations share an install or require a coordinated JSON edit. Review them as a unit.'))
    }
  }
  detail.append(button('more back','↑ Back to results',()=>items.querySelector('[aria-current=true]')?.focus()))
}
function render(preferred) {
  const list=filtered()
  const total=Math.max(1,Math.ceil(list.length/pageSize))
  page=Math.max(0,Math.min(page,total-1))
  const batch=list.slice(page*pageSize,(page+1)*pageSize)
  for(const [key,b] of filters) b.setAttribute('aria-pressed',String(filter===key))
  const noun=filter==='review'?' review item':' package path'
  byId('count').textContent=number(list.length)+noun+(list.length===1?'':'s')
  byId('order').textContent=byName?'Name A–Z':'Largest first'
  byId('order').hidden=filter==='review'||list.length<2
  byId('page').textContent=number(page+1)+' / '+number(total)
  byId('prev').disabled=page===0
  byId('next').disabled=page+1>=total
  items.replaceChildren()
  items.scrollTop=0
  for(const row of batch) {
    const b=button('item',undefined,()=>{
      show(row)
      if(matchMedia('(max-width:850px)').matches) {
        detail.focus({preventScroll:true})
        detail.scrollIntoView({block:'start'})
      }
    })
    b.dataset.key=row.index
    const text=el('span')
    const subtitle=row.kind==='review'?row.reason:labels[row.kind]+' · '+row.version
    text.append(el('span','file',row.name),el('span','dir',subtitle))
    if(row.bytes!==null&&measuredBytes) text.append(share(row))
    b.append(el('span','dot '+row.kind),text)
    if(row.kind!=='review') b.append(el('span',row.bytes===null?'bytes review':'bytes known',size(row.bytes)))
    items.append(b)
  }
  if(batch.length) show(batch.find(r=>r.index===preferred)??batch[0])
  else {
    detail.replaceChildren(el('p','copy','Only selected lock-backed changes contribute to installed bytes.'))
    items.append(el('p','empty',rows.length?'No matches in this view.':'No unused npm declarations found.'))
    if(rows.length) items.append(button('reset','Reset filters',()=>{
      query.value=''
      filter=packages.length?'all':'review'
      page=0
      render()
    }))
  }
}
byId('order').addEventListener('click',()=>{byName=!byName;page=0;render()})
byId('prev').addEventListener('click',()=>{page--;render()})
byId('next').addEventListener('click',()=>{page++;render()})
query.addEventListener('input',()=>{page=0;render()})
document.addEventListener('keydown',event=>{
  if(event.ctrlKey||event.metaKey||event.altKey) return
  if(event.key==='/'&&document.activeElement!==query) {
    event.preventDefault()
    query.focus()
  }
  if(event.key==='Escape'&&document.activeElement===query) {
    query.value=''
    page=0
    render()
    query.blur()
  }
})
render()
`
