// Shared by the inline viewer and its tests. Keep selection independent of
// the current search, sort order and page. The engine already resolved overlaps.
export const shortlist = String.raw`
function makeShortlist(fingerprint,flags) {
  const command = 'shrink-anything ' + (flags && typeof flags === 'string' && /^(?:--(?:full|deep|assets|graph|deps)(?: |$))+$/.test(flags) ? flags+' ' : '')
  const limit = 100
  const picked = new Map()
  function canExplain(item) {
    return item.status !== 'invalid' && typeof item.id === 'string' && /^[a-f0-9]{12}$/.test(item.id)
  }
  function canPick(item) {
    return item.status === 'ready' && item.risk === 'safe' && canExplain(item)
  }
  function details(item) {
    if (!canExplain(item)) return []
    const suffix = item.status === 'surface' ? ' --surface' : ''
    const lines = [['Copy explain command', command+'explain ' + item.id + suffix]]
    if (canPick(item) || item.status === 'overlap') {
      lines.push(['Copy plan command', command+'plan --id ' + item.id])
    }
    return lines
  }
  function change(items, checked) {
    let overflow = false
    for (const item of items) {
      if (!canPick(item)) continue
      if (!checked) picked.delete(item.id)
      else if (!picked.has(item.id)) {
        if (picked.size === limit) overflow = true
        else picked.set(item.id, item)
      }
    }
    return overflow
  }
  function summary() {
    const items = [...picked.values()]
    const bytes = items.reduce((sum, item) => sum + item.bytes, 0)
    return { items, bytes, full: items.length === limit }
  }
  function commands() {
    // Omitting --id would plan every eligible edit. Never fall back to that.
    if (!picked.size) return
    const ids = [...picked.keys()].join(',')
    const plan = command+'plan --id ' + ids
    const verify = typeof fingerprint === 'string' && /^[a-f0-9]{64}$/.test(fingerprint)
      ? command+'verify --expect ' + fingerprint + ' --id ' + ids + ' -- <trusted-check>'
      : undefined
    return { plan, verify }
  }
  return {
    limit, canPick, details, change, summary, commands,
    has: item => picked.has(item.id),
    clear: () => picked.clear()
  }
}
`
