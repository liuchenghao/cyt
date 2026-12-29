// Embedded by cdp.rs in the same page expression for WebView, CDP and BiDi.
function textOf(el) { return el.innerText || el.textContent || '' }

function disabled(el) {
  return el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true'
}

function visible(el) {
  if (!el?.isConnected) return false
  const style = getComputedStyle(el)
  if (style.display === 'none' || style.visibility !== 'visible') return false
  for (let node = el; node; node = node.parentElement) {
    if (Number(getComputedStyle(node).opacity) === 0) return false
  }
  const rect = el.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

function readState(nodes, attr) {
  const el = nodes[0]
  return {
    found: !!el, visible: nodes.some(visible), length: nodes.length,
    text: el ? textOf(el).trim() : '',
    collectionText: nodes.map(node => node.textContent || '').join(''),
    value: el && 'value' in el ? String(el.value) : '',
    disabled: !!el && disabled(el), checked: !!el?.checked,
    classes: el ? [...el.classList].join(' ') : '',
    empty: nodes.some(node => node.matches(':empty')),
    attr: el && attr ? el.getAttribute(attr) ?? '' : '',
    attrFound: !!(el && attr && el.hasAttribute(attr)),
  }
}

function cssOf(selector) {
  // A list of simple visible classes has the same post-filter on each
  // branch. Leave native CSS lists (including commas in values) intact.
  if (/^\s*\.[\w-]+:visible(?:\s*,\s*\.[\w-]+:visible)+$/.test(selector)) {
    return selector.replace(/:visible/g, '')
  }
  return selector.endsWith(':visible') ? selector.slice(0, -8) || '*' : selector
}

function matches(node, selector) {
  return selector == null || (node.matches(cssOf(selector)) && (!selector.endsWith(':visible') || visible(node)))
}

function queryAll(root, selector) {
  // Keep CSS lists intact, including commas inside attribute values and :is().
  const nodes = Array.from(root.querySelectorAll(cssOf(selector)))
  return selector.endsWith(':visible') ? nodes.filter(visible) : nodes
}

function unique(nodes, reverse = false) {
  const ordered = [...new Set(nodes)]
  ordered.sort((a, b) => a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
  return reverse ? ordered.reverse() : ordered
}

function containsIn(roots, selector, text, regex) {
  const pattern = regex ? new RegExp(text) : null
  const pool = roots.flatMap(root => queryAll(root, selector ?? '*'))
  function bestMatch(nodes) {
    let best, bestSize, bestVisible, bestDepth
    for (const node of nodes) {
      const value = textOf(node)
      if (!(pattern ? pattern.test(value) : value.includes(text))) continue
      const shown = visible(node)
      let depth = 0
      for (let p = node; p; p = p.parentElement) depth++
      if (!best || (shown && !bestVisible) || (shown === bestVisible &&
        (value.length < bestSize || (value.length === bestSize && depth > bestDepth)))) {
        best = node
        bestSize = value.length
        bestVisible = shown
        bestDepth = depth
      }
    }
    return best
  }
  const best = bestMatch(pool) || bestMatch(roots.filter(node => matches(node, selector)))
  return best ? [best] : []
}

function traverse(nodes, { op, sel, filter }) {
  // Older filter callbacks with textContent.includes are lowered to a tagged string.
  if (op === 'filter' && sel.charCodeAt(0) === 5) {
    return nodes.filter(node => (node.textContent || '').includes(sel.slice(1)))
  }
  // Validate even when no node has a sibling/child to test. Invalid CSS cannot prove absence.
  for (const selector of [sel, filter]) {
    if (selector != null) document.documentElement.matches(cssOf(selector))
  }
  if (op === 'find') return unique(nodes.flatMap(node => queryAll(node, sel)))
  if (op === 'filter' || op === 'not') {
    return nodes.filter(node => matches(node, sel) === (op === 'filter'))
  }
  if (op === 'children') return nodes.flatMap(node => [...node.children].filter(child => matches(child, sel)))
  if (op === 'siblings') {
    return unique(nodes.flatMap(node => [...(node.parentElement?.children || [])]
      .filter(child => child !== node && matches(child, sel))))
  }
  const until = op.endsWith('Until')
  const previous = op.startsWith('prev')
  const ancestor = op.startsWith('parent') || op === 'closest'
  const direction = ancestor ? 'parentElement' : previous ? 'previousElementSibling' : 'nextElementSibling'
  const adjacent = op === 'parent' || op === 'next' || op === 'prev'
  const result = []
  for (const node of nodes) {
    for (let cur = op === 'closest' ? node : node[direction]; cur; cur = cur[direction]) {
      if (until && sel != null && matches(cur, sel)) break
      if (matches(cur, until ? filter : sel)) {
        result.push(cur)
        if (op === 'closest') break
      }
      if (adjacent) break
    }
  }
  if (nodes.length < 2 || op === 'prev' || op === 'next') return result
  return unique(result, op.startsWith('parents') || (previous && !adjacent))
}

function locate(spec) {
  let nodes = spec.text == null ? queryAll(document, spec.selector)
    : containsIn([document.body], spec.selector, spec.text, spec.textRegex)
  for (const op of spec.ops) {
    if (op.op === 'index') {
      const i = op.i < 0 ? nodes.length + op.i : op.i
      nodes = nodes[i] ? [nodes[i]] : []
    } else if (op.op === 'contains') {
      nodes = containsIn(nodes, op.sel, op.text, op.regex)
    } else {
      nodes = traverse(nodes, op)
    }
  }
  return nodes
}
