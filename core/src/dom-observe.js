// Embedded inside dom_script. Resolve all checks and log segments in one JS turn.
function observe(checks, parts) {
  const cache = new Map()
  function stateFor(queries, field) {
    const key = JSON.stringify(queries)
    if (!cache.has(key)) {
      const selected = queries.reduce((items, op) => op.op === 'first'
        ? items.slice(0, 1) : traverse(items, { op: 'find', sel: op.selector }), nodes)
      const state = readState(selected, spec.attr)
      // jQuery css('display') reads the first node only; this is not :visible.
      state.displayed = !!selected.length && getComputedStyle(selected[0]).display !== 'none'
      cache.set(key, state)
    }
    const state = cache.get(key)
    if (field === 'trimmedText') return { ...state, collectionText: state.collectionText.trim() }
    if (field === 'normalizedText') return { ...state, collectionText: state.collectionText.replace(/\s+/g, ' ').trim() }
    return state
  }
  const states = checks.map(([queries, field]) => stateFor(queries, field))
  const argument = parts.map(part => {
    if (typeof part === 'string') return part
    const state = stateFor(part.queries, part.field)
    let value = part.field === 'length' ? state.length
      : part.field === 'displayed' ? state.displayed : state.collectionText
    if (part.limit != null) value = value.slice(0, part.limit)
    return part.json ? JSON.stringify(value) : String(value)
  }).join('')
  return [states, argument]
}
