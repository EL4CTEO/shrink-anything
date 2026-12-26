/** The offline viewer never injects a project string into markup or a URL. */
export const viewer = String.raw`
'use strict';
const $ = id => document.getElementById(id)
const data = JSON.parse($('payload').textContent)
const graph = data.kind === 'graph'
const paths = new Map(), incoming = new Map(), outgoing = new Map(), predecessor = new Map()
const exportsByPath = new Map(), groups = new Map()
function append(index,key,value) {
  if (!index.has(key)) index.set(key,[])
  index.get(key).push(value)
}
if (graph) {
  for (const edge of data.edges) {
    append(incoming,edge.to,edge)
    append(outgoing,edge.from,edge)
  }
  for (const item of data.exports) append(exportsByPath,item.path,item)
  for (const group of data.groups) for (const path of group.paths) groups.set(path,group)
  const queue = []
  for (const node of data.nodes) if (node.reasons.length) {
    queue.push(node.path)
    predecessor.set(node.path,null)
  }
  for (let i=0;i<queue.length;i++) {
    for (const edge of outgoing.get(queue[i]) || []) {
      if (predecessor.has(edge.to)) continue
      predecessor.set(edge.to,edge)
      queue.push(edge.to)
    }
  }
}
function status(file) {
  if (!graph) return file.action
  if (groups.has(file.path)) return 'isolated'
  if (exportsByPath.has(file.path)) return 'export'
  if (file.reasons.length) return 'entry'
  return file.reachable ? 'linked' : 'unresolved'
}
const weight = graph ? {isolated:0,export:1,unresolved:2,entry:3,linked:4} : {exclude:0,review:1,keep:2}
const filters = graph ? {all:'All',isolated:'Isolated',export:'Exports',entry:'Roots',linked:'Reachable',unresolved:'Unresolved'} : {all:'All', exclude:'Excluded',review:'For review',keep:'Kept'}
const labels = {isolated:'Isolated group',export:'Export change',unresolved:'No known path',entry:'Entry point',linked:'Reachable',exclude:'Proposed exclusion',review:'Optional review',keep:'Included'}
const list = (graph ? data.nodes : data.files).map(node=>{
  paths.set(node.path,node)
  return {...node,state:status(node)}
})
function el(tag,cls,value) {
  const x = document.createElement(tag)
  if (cls) x.className=cls
  if (value !== undefined) x.textContent=String(value)
  return x
}
function button(cls,text,fn) {
  const b=el('button',cls,text)
  b.type='button'
  b.addEventListener('click',fn)
  return b
}
function bytes(n) {
  if (n<1024) return n+' B'
  const k=Math.min(3,Math.floor(Math.log(n)/Math.log(1024)))
  return (n/1024**k).toFixed(1)+' '+['B','KiB','MiB','GiB'][k]
}
function link(path,note) {
  const b=button('link',path,()=>choose(path))
  if (note) b.append(el('span','',note))
  return b
}
function pair(label,value) {
  const p=el('div','pair')
  p.append(el('span','',label),el('strong','',value))
  return p
}
const detail=$('detail')
function section(title,entries,trail=false) {
  if (!entries.length) return
  const area=el('div',trail?'trail':'')
  detail.append(el('h3','',title),area)
  let n=0
  function more() {
    const end=Math.min(n+20,entries.length)
    for (;n<end;n++) area.append(link(entries[n][0],entries[n][1]))
    if (n<entries.length) {
      const b=button('more','Show more ('+(entries.length-n)+')',()=>{b.remove();more()})
      area.append(b)
    }
  }
  more()
}
function renderDetail(node) {
  detail.replaceChildren()
  detail.scrollTop=0
  if(!node) {detail.append(el('p','copy','Select a file to inspect the evidence.'));return}
  const path=node.path
  const current=status(node)
  const top=el('div','chipline')
  top.append(el('span',current,labels[current]),el('span','bytes',bytes(node.bytes)))
  detail.append(top,el('h2','',path.split('/').pop()),el('p','path',path),el('hr'))
  if (!graph) {
    detail.append(el('p','copy',node.reason),pair('Category',node.category),pair('Original',node.bytes.toLocaleString('en-US')+' B'),
      pair('Proposed',node.action==='exclude' ? 'Excluded' : (node.afterBytes ?? node.bytes).toLocaleString('en-US')+' B'))
    const related=list.filter(other=>other.category===node.category && other.path!==path).sort((a,b)=>b.bytes-a.bytes)
    section('Also in '+node.category,related.map(item=>[item.path,bytes(item.bytes)]))
    return
  }
  if(node.protected) detail.append(el('p','copy','Protected input. It can establish usage but cannot be edited.'))
  const group=groups.get(path)
  if (group) {
    detail.append(el('p','copy','No known entry reaches this group. Check external callers and dynamic paths before removing it.'))
    section('One group · '+bytes(group.bytes),group.paths.map(p=>[p,bytes(paths.get(p).bytes)]))
  } else if (node.reasons.length) {
    detail.append(el('h3','','Why it stays'))
    for(const reason of node.reasons) detail.append(el('p','copy',reason))
  } else if (predecessor.has(path)) {
    const trail = []
    let step = path
    while (predecessor.get(step)) {
      const edge=predecessor.get(step)
      trail.push([step,edge.kind+' from line '+edge.line+' of the previous file'])
      step=edge.from
    }
    trail.push([step,'Entry point'])
    section('Shortest path · '+(trail.length-1)+' links',trail.reverse(),true)
  } else detail.append(el('p','copy','No automatic removal proposed. Check unrecognized entry points and dynamic code.'))
  const changes=exportsByPath.get(path)||[]
  if(changes.length) {
    detail.append(el('h3','','Proposed export changes'))
    for(const f of changes) detail.append(pair(f.action+' '+f.name,'line '+f.line+' · '+bytes(f.bytes)))
  }
  const uses=incoming.get(path)||[], deps=outgoing.get(path)||[]
  section('Imported by · '+uses.length, uses.map(e=>[e.from,e.kind+' · line '+e.line]))
  section('Imports · '+deps.length, deps.map(e=>[e.to,e.kind+' · line '+e.line]))
}
const pageSize=30, query=$('query')
let selected=data.focus, matches=[], page=0, sort=0, filter='all'
const filtersUI=new Map()
function eligible(f,k) {
  if(k==='all') return true
  if(k==='entry') return !!f.reasons.length
  if(k==='linked') return f.reachable
  return f.state===k
}
function renderItems(reset) {
  const container=$('items')
  const scroll=reset?0:container.scrollTop
  container.replaceChildren()
  $('count').textContent=matches.length.toLocaleString('en-US')+(matches.length===1?' file':' files')
  if(!matches.length) container.append(el('p','empty',list.length?'No matching paths.':'No entries in this report.'))
  if(!matches.length && list.length) container.append(button('reset','Reset filters',()=>{filter='all';query.value='';search()}))
  for (const f of matches.slice(page*pageSize,(page+1)*pageSize)) {
    const row=button('item',undefined,()=>{
      selected=f.path
      for(const b of container.children)b.setAttribute('aria-current',String(b===row))
      renderDetail(f)
      if (matchMedia('(max-width:850px)').matches) detail.scrollIntoView({block:'start'})
    })
    row.title=f.path+' · '+labels[f.state]
    row.setAttribute('aria-current',String(selected===f.path))
    row.setAttribute('aria-label',row.title+' · '+bytes(f.bytes))
    const path=el('span'), split=f.path.lastIndexOf('/')
    path.append(el('span','file',f.path.slice(split+1)),el('span','dir',split<0?'./':f.path.slice(0,split+1)))
    row.append(el('span','dot '+f.state),path,el('span','bytes',bytes(f.bytes)))
    container.append(row)
  }
  container.scrollTop=scroll
  $('prev').disabled=page===0
  $('next').disabled=(page+1)*pageSize>=matches.length
  $('page').textContent=matches.length?'Page '+(page+1)+' of '+Math.ceil(matches.length/pageSize):'—'
  renderDetail(paths.get(selected))
}
function search(target) {
  const q=query.value.trim().toLowerCase()
  for (const [k,b] of filtersUI) b.setAttribute('aria-pressed',String(filter===k))
  matches=list.filter(f=>eligible(f,filter)&&(!q||f.path.toLowerCase().includes(q)||(f.category||'').toLowerCase().includes(q)))
  matches.sort((a,b)=>(sort===0?weight[a.state]-weight[b.state]:0)||(sort===2?0:b.bytes-a.bytes)||a.path.localeCompare(b.path))
  const index=Math.max(0,matches.findIndex(x=>x.path===target))
  page=Math.floor(index/pageSize)
  selected=matches[index]?.path
  $('order').textContent=['Priority ↓','Largest ↓','Name A–Z'][sort]
  renderItems(true)
  if (target) {
    const b=$('items').querySelector('[aria-current=true]')
    if (b) $('items').scrollTop=b.offsetTop-$('items').firstElementChild.offsetTop
  }
}
function choose(path) {
  if (!paths.has(path)) return
  if(!matches.some(x=>x.path===path)){filter='all';query.value=''}
  search(path)
  detail.focus({preventScroll:true})
}
for(const [k,name] of Object.entries(filters)){
  if(k!=='all'&&!list.some(f=>eligible(f,k))) continue
  const b=button('',name,()=>{filter=k;search()})
  filtersUI.set(k,b)
  $('filters').append(b)
}
query.addEventListener('input',()=>search())
$('order').onclick=()=>{sort=(sort+1)%3;search(selected)}
function jump(n) {page=n;selected=matches[page*pageSize]?.path;renderItems(true)}
$('prev').onclick=()=>jump(page-1)
$('next').onclick=()=>jump(page+1)
document.addEventListener('keydown',e=>{
  if(e.ctrlKey||e.altKey||e.metaKey) return
  if(e.key==='/'&&e.target!==query){e.preventDefault();query.focus();query.select()}
  if(e.key==='Escape'&&e.target===query){query.value='';search();query.blur()}
  if(e.target.closest('#items')&&['ArrowDown','ArrowUp'].includes(e.key)) {
    const b=e.key==='ArrowDown'?e.target.nextElementSibling:e.target.previousElementSibling
    if(b&&b.matches('.item')){e.preventDefault();b.focus();b.click()}
  }
})
search(selected)
`
