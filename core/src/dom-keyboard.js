// Synthetic keyboard events have no browser editing default. Apply the edit only
// after the page has had a chance to cancel keydown, keypress and beforeinput.
function typeKeys(el, parts, alreadyFocused) {
  const editable = el.isContentEditable
  if (editable && el.childElementCount) return fail('仅支持纯文本 contenteditable')
  const read = () => editable ? el.textContent : el.value
  const selectable = !editable && el.selectionStart != null
  let start, end
  function select(a, b = a) {
    start = a
    end = b
    if (selectable) el.setSelectionRange(a, b)
    if (editable && el.firstChild) {
      const range = document.createRange()
      range.setStart(el.firstChild, a)
      range.setEnd(el.firstChild, b)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
    }
  }
  if (alreadyFocused && selectable) select(el.selectionStart, el.selectionEnd)
  else select(read().length)

  function edit(data, inputType) {
    const init = { bubbles: true, composed: true, inputType, data }
    if (!el.dispatchEvent(new InputEvent('beforeinput', { ...init, cancelable: true }))) return
    if (!el.isConnected || el.readOnly || disabled(el)) return
    const old = read()
    const next = old.slice(0, start) + (data ?? '') + old.slice(end)
    if (data && el.maxLength >= 0 && next.length > el.maxLength) return
    if (editable) el.textContent = next
    else {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, next)
    }
    select(Math.min(read().length, start + (data?.length ?? 0)))
    if (read() === old) return
    if (!editable) primeChange(el, old)
    el.dispatchEvent(new InputEvent('input', init))
  }

  function press(key, printable) {
    const value = read()
    if (selectable) { start = el.selectionStart; end = el.selectionEnd }
    if (key === 'selectAll') return select(0, value.length)
    if (key === 'moveToStart') return select(0)
    if (key === 'moveToEnd') return select(value.length)
    const code = !printable ? key : /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}`
      : /^\d$/.test(key) ? `Digit${key}` : key === ' ' ? 'Space' : ''
    const keyCode = printable ? key.toUpperCase().codePointAt(0) : {
      Backspace: 8, Enter: 13, Escape: 27, End: 35, Home: 36,
      ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46,
    }[key]
    function send(type) {
      const which = type === 'keypress' && printable ? key.codePointAt(0) : keyCode
      return el.dispatchEvent(new KeyboardEvent(type, {
        bubbles: true, composed: true, cancelable: true, key, code,
        keyCode: which, which, charCode: type === 'keypress' ? which : 0,
      }))
    }
    // WebKit can activate the default submitter during a synthetic keypress.
    // Also respect pages that submit from their own key handler, even if cancelled.
    const form = key === 'Enter' && el.form
    let activated = false
    function observe(event) {
      const button = event.target.closest('button,input')
      if (event.target === form || (button?.form === form && button.type === 'submit')) {
        activated = true
        el[changeKey]?.()
      }
    }
    if (form) {
      document.addEventListener('click', observe, true)
      document.addEventListener('submit', observe, true)
    }
    let proceed
    try {
      proceed = send('keydown') && (!(printable || key === 'Enter') || send('keypress'))
    } finally {
      if (form) {
        document.removeEventListener('click', observe, true)
        document.removeEventListener('submit', observe, true)
      }
    }
    if (proceed && el.isConnected && !el.readOnly && !disabled(el)) {
      // DOM selection offsets are UTF-16; never split a surrogate pair.
      const left = start - (/^[\uDC00-\uDFFF]$/.test(value[start - 1]) ? 2 : 1)
      const right = end + (/^[\uD800-\uDBFF]$/.test(value[end]) ? 2 : 1)
      if (printable) edit(key, 'insertText')
      else if (key === 'Backspace' || key === 'Delete') {
        if (start === end) {
          if (key === 'Backspace') start = Math.max(0, left)
          else end = Math.min(value.length, right)
        }
        if (start !== end) edit(null, key === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward')
      } else if (key === 'ArrowLeft') select(start !== end ? start : Math.max(0, left))
      else if (key === 'ArrowRight') select(start !== end ? end : Math.min(value.length, right))
      else if (key === 'Home') select(0)
      else if (key === 'End') select(value.length)
      else if (key === 'Enter') {
        if (editable || el instanceof HTMLTextAreaElement) edit('\n', 'insertLineBreak')
        else {
          el[changeKey]?.()
          if (!activated && el.isConnected && el.form) implicitSubmit(el.form)
        }
      }
    }
    if (el.isConnected) send('keyup')
  }

  for (const part of parts) {
    const literal = typeof part === 'string'
    // Native date/time and numeric controls discard incomplete values (e.g. "1.").
    if (literal && el.matches('input') && /^(date|time|month|week|datetime-local|number)$/.test(el.type)) {
      if (!el.isConnected || el.readOnly || disabled(el)) return fail('输入期间控件已不可用')
      edit(part, 'insertText')
      continue
    }
    for (const key of literal ? part : [part.key]) {
      if (!el.isConnected) return fail('输入期间元素已脱离 DOM')
      if (el.readOnly || disabled(el)) return fail('输入期间元素变为只读或禁用')
      if (document.activeElement !== el) return fail('输入期间元素失去焦点')
      press(key, literal || key === '{')
    }
  }
  return done
}

// Consecutive type()/clear() calls share the value at the start of editing.
function primeChange(el, original) {
  if (el[changeKey]) return
  function commit() {
    el.removeEventListener('blur', commit, true)
    delete el[changeKey]
    if (el.value !== original) el.dispatchEvent(new Event('change', { bubbles: true }))
  }
  el[changeKey] = commit
  el.addEventListener('blur', commit, true)
}

function implicitSubmit(form) {
  const controls = Array.from(form.elements)
  const button = controls.find(node => node.type === 'submit')
  if (button) {
    if (!disabled(button)) button.click()
  } else if (controls.filter(node => node.matches('input') && /^(text|search|tel|url|email|password|date|month|week|time|datetime-local|number)$/.test(node.type)).length === 1) {
    HTMLFormElement.prototype.requestSubmit.call(form)
  }
}
