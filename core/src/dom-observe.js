// Embedded inside dom_script. Only deserialized operations, never callback source.
function observe(checks, tasks, click) {
  const cache = new Map()
  function nodeText(el, mode) {
    const text = el.textContent || ''
    if (mode === 'normalize') return text.replace(/\s+/g, ' ').trim()
    return mode === 'trim' ? text.trim() : text
  }
  function matchesText(el, predicate) {
    const text = nodeText(el, predicate.text)
    return predicate.includes ? text.includes(predicate.value) : text === predicate.value
  }
  function bounded(items) {
    if (items.length > 1000) throw Error('节点数组超过 1000 项')
    return items
  }
  function selectedFor(queries) {
    const key = JSON.stringify(queries)
    if (cache.has(key)) return cache.get(key)
    let items = nodes, value, fallback
    const last = queries[queries.length - 1]
    // All column checks on a given row collection share one scan.
    if (last?.op === 'column') {
      const rows = selectedFor(queries.slice(0, -1))
      const [index, column] = last.selector
      if (!rows.value[index]) throw Error('未找到集合中的指定行')
      const result = { items: rows.items, value: rows.value[index][column] }
      cache.set(key, result)
      return result
    }
    // Share the original list across predicates and both operands of an expect.
    const start = queries.findIndex(q => q.op === 'array' || q.op === 'column' || q.op === 'mapText') + 1
    let operations = queries
    if (start && start < queries.length) {
      const source = selectedFor(queries.slice(0, start))
      items = source.items
      value = source.value
      operations = queries.slice(start)
    }
    for (const [index, { op, selector: arg }] of operations.entries()) {
      switch (op) {
        case 'first': items = items.slice(0, 1); break
        case 'index': {
          const i = arg < 0 ? items.length + arg : arg
          items = items[i] ? [items[i]] : []
          break
        }
        case 'find': case 'filter': items = traverse(items, { op, sel: arg }); break
        case 'required': if (!items.length) throw Error('未找到原生节点'); break
        case 'body': items = [document.body]; break
        case 'native': {
          if (!items[0]) throw Error('未找到原生节点')
          const list = items[0].querySelectorAll(arg)
          items = Array.from(operations[index + 1]?.op === 'array' ? bounded(list) : list)
          break
        }
        case 'array': bounded(items); break
        case 'select': items = items.filter(el => matchesText(el, arg)); break
        case 'some': value = items.some(el => matchesText(el, arg)); break
        case 'every': value = items.every(el => matchesText(el, arg)); break
        case 'childPresent': value = !!items[0]?.querySelector(arg); break
        case 'mapText': value = bounded(items).map(el => nodeText(el, arg)); break
        case 'sliceTexts': value = bounded(value).map(text => text.slice(0, arg)); break
        case 'stringAt': value = value[arg]; break
        case 'stringCount': value = value.length; break
        case 'hasString': value = value.includes(arg); break
        case 'attribute': value = items[0]?.getAttribute(arg) ?? undefined; break
        case 'class': value = items.some(el => el.classList.contains(arg)); break
        case 'htmlIncludes': value = (items[0]?.innerHTML || (fallback ?? items[0]?.innerHTML)).includes(arg); break
        case 'includes': value = items.map(el => el.textContent || '').join('').includes(arg); break
        case 'or': fallback = arg; break
        case 'textList': value = items.map(el => (el.textContent || '').trim()).filter(Boolean); break
        case 'rows':
          value = items.map(row => {
            const result = Object.create(null)
            for (const { key, css, suffix } of arg) {
              const texts = []
              for (const el of row.querySelectorAll(css)) {
                const text = (el.textContent || '').trim()
                if (text) texts.push(text + (suffix ? (el.className.includes(suffix[0]) ? suffix[1] : suffix[2]) : ''))
              }
              result[key] = texts
            }
            return result
          })
          break
        default: throw Error('未知元素查询')
      }
    }
    const result = { items, value, fallback }
    cache.set(key, result)
    return result
  }
  function read(queries, field) {
    const { items, value, fallback } = selectedFor(queries)
    const first = items[0]
    const text = () => items.map(el => el.textContent || '').join('')
    switch (field) {
      case 'length': return items.length
      case 'text': return text() || fallback || ''
      case 'textLength': return value ?? text().length
      case 'trimmedText': return text().trim()
      case 'normalizedText': return text().replace(/\s+/g, ' ').trim()
      case 'html': return first?.innerHTML || (fallback ?? first?.innerHTML)
      case 'valueOrNull': return first ? first.value : null
      case 'valueOrEmpty': return first ? first.value : ''
      case 'value': return first?.value
      case 'display': return first && getComputedStyle(first).display
      case 'displayed': return !!first && getComputedStyle(first).display !== 'none'
      case 'present': case 'node': case 'nullableNode': return !!first
      case 'attribute': case 'boolean': case 'strings': case 'rows': return value
      default: throw Error('未知元素字段')
    }
  }
  const states = checks.map(([queries, field]) => {
    const { items } = selectedFor(queries)
    if (field === 'elements') return readState(items, spec.attr)
    const observed = read(queries, field)
    // Scalar reads don't need layout or unrelated input values.
    const state = readState([], null)
    state.found = !!items.length
    state.length = field === 'textLength' ? observed : items.length
    if (field === 'displayed') state.displayed = observed
    else if (['text', 'trimmedText', 'normalizedText'].includes(field)) state.collectionText = observed
    else state.observed = observed
    return state
  })
  const args = tasks.map(parts => parts.map(part => {
    if (typeof part === 'string') return part
    let value = read(part.queries, part.field)
    if (part.limit != null) value = value.slice(0, part.limit)
    return String(part.json ? JSON.stringify(value) : value)
  }).join(''))
  let outcome = null
  if (click) {
    // Only matching positive presence checks can precede this terminal action.
    // Capture the reference once, even when the first click changes the DOM.
    const { items } = selectedFor(click.queries)
    const target = items[click.index]
    outcome = 'skipped'
    if (items.length >= click.minimum) {
      outcome = target.matches(':disabled') ? 'disabled' : 'invoked'
      for (let n = 0; n < click.times; n++) target.click()
    }
  }
  return [states, args, outcome]
}
