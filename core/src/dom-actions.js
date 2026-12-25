// One synchronous attempt. Only return retry before sending the first interaction.
const done = { status: 'done' }
const retry = (reason, point) => ({ status: 'retry', reason, point })
const fail = reason => ({ status: 'failed', reason })
const changeKey = Symbol.for('ttt.pendingChange')

// A background WebView or Firefox tab can move activeElement without a blur event.
function moveFocus(next) {
  const current = document.activeElement
  if (current === next) return
  current?.[changeKey]?.()
  let blurred = false, focused = false
  const onBlur = () => { blurred = true }
  const onFocus = () => { focused = true }
  current?.addEventListener('blur', onBlur, true)
  next?.addEventListener('focus', onFocus, true)
  try {
    if (next) next.focus({ preventScroll: true })
    else current?.blur()
  } finally {
    current?.removeEventListener('blur', onBlur, true)
    next?.removeEventListener('focus', onFocus, true)
  }
  if (!blurred && current && current !== document.body && document.activeElement !== current) {
    current.dispatchEvent(new FocusEvent('blur', { relatedTarget: next }))
  }
  if (!focused && next && document.activeElement === next) {
    next.dispatchEvent(new FocusEvent('focus', { relatedTarget: current }))
  }
}

function perform(nodes, { name, extra, force, keys }, previous) {
  const el = nodes[0]
  if (!el?.isConnected) return retry('元素已脱离 DOM，等待重新定位')
  if (name === 'set') {
    if (!nodes.every(node => node.matches('input:not([type=file]), textarea, select:not([multiple])'))) {
      return fail('val 写入仅支持普通输入框、文本域和单选下拉框')
    }
    for (const node of nodes) node.value = extra
    return done
  }
  if (nodes.length !== 1) return fail(`${name} 需要单个元素，实际匹配 ${nodes.length} 个`)
  if (name === 'scrollIntoView') {
    scrollToTarget(el)
    return done
  }
  if (name === 'submit') {
    if (!(el instanceof HTMLFormElement)) return fail('submit 只能用于 form')
    if (el.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))) {
      HTMLFormElement.prototype.submit.call(el)
    }
    return done
  }
  if (name === 'blur') {
    if (document.activeElement !== el) return fail('blur 需要已获得焦点的元素')
    moveFocus(null)
    return done
  }
  const editing = name === 'type' || name === 'clear'
  const checking = name === 'check' || name === 'uncheck'
  if (checking && !el.matches('input[type=checkbox],input[type=radio]')) return fail('元素不能勾选')
  if (name === 'uncheck' && el.type === 'radio') return fail('uncheck 只能用于复选框')
  if (editing && !el.isContentEditable && !el.matches('input,textarea')) return fail('元素不能输入')
  if (editing && el.matches('input') && /^(checkbox|radio|file|button|submit|image|reset|hidden|range|color)$/.test(el.type)) {
    return fail(`type 不支持输入框类型 ${el.type}`)
  }
  if (name === 'click' && el.matches('select')) return fail('下拉框请使用 select')
  let option
  if (name === 'select') {
    if (!el.matches('select:not([multiple])')) return fail('select 需要单选下拉框')
    const options = Array.from(el.options)
    option = options.find(o => o.value === extra) || options.find(o => o.text.trim() === extra)
    if (!option) return retry('没有这个选项')
    if (disabled(option) || option.closest('optgroup[disabled]')) return retry('选项被禁用')
  }
  if (!force) {
    if (disabled(el) || el.closest('[aria-disabled="true"]')) return retry('元素被禁用')
    if (editing && el.readOnly) return retry('输入框只读')
    if (!visible(el)) return retry('元素不可见')
    if (name === 'focus') {
      moveFocus(el)
      return document.activeElement === el ? done : fail('元素不能获得焦点')
    }
    if (getComputedStyle(el).pointerEvents === 'none') return retry('元素设置了 pointer-events: none')
    scrollToTarget(el)
  }
  if (!el.isConnected) return retry('元素已脱离 DOM，等待重新定位')
  const rect = el.getBoundingClientRect()
  const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2
  const target = force ? el : document.elementFromPoint(x, y)
  if (!force) {
    if (!target) return retry('元素中心不在可交互区域内')
    if (!el.contains(target)) return retry(`元素中心被 ${target.localName}${target.id ? '#' + target.id : ''} 遮挡`)
    // Page coordinates ignore our own viewport scroll. Keep history local to this command.
    const point = [x + window.scrollX, y + window.scrollY]
    if (!previous) return retry('等待确认元素位置稳定', point)
    if (Math.hypot(point[0] - previous[0], point[1] - previous[1]) > 5) return retry('元素仍在移动', point)
  }
  if (name === 'trigger') {
    const init = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y }
    const Kind = extra.startsWith('mouse') ? MouseEvent : ['blur','focus'].includes(extra) ? FocusEvent : Event
    el.dispatchEvent(new Kind(extra, init))
    return done
  }
  if (name === 'select') {
    moveFocus(el)
    if (!el.isConnected || !el.contains(option)) return fail('获得焦点后选项已脱离 DOM')
    if (el.selectedIndex !== option.index) {
      el.selectedIndex = option.index
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }
    return done
  }
  if (checking && el.checked === (name === 'check')) {
    el.indeterminate = false
    return done
  }
  const alreadyFocused = document.activeElement === el
  if (!editing || !alreadyFocused) {
    const error = clickAt(target, name, x, y, force)
    if (error) return fail(error)
  }
  if (editing) {
    if (!el.isConnected) return fail('输入前元素已脱离 DOM')
    if (document.activeElement !== el && !el.isContentEditable) return fail('输入框未获得焦点')
    return typeKeys(el, keys, alreadyFocused)
  }
  if (checking && el.checked !== (name === 'check')) return fail('勾选状态没有改变')
  return done
}

function scrollToTarget(el) {
  const options = { block: 'center', inline: 'center' }
  try { el.scrollIntoView({ ...options, behavior: 'instant' }) }
  catch (error) {
    if (!(error instanceof TypeError)) throw error
    el.scrollIntoView(options)
  }
}

function clickAt(target, name, x, y, force) {
  const right = name === 'rightclick'
  const count = name === 'dblclick' ? 2 : 1
  function send(type, detail, buttons) {
    const pointer = type.startsWith('pointer') && typeof PointerEvent !== 'undefined'
    const Kind = pointer ? PointerEvent : MouseEvent
    return target.dispatchEvent(new Kind(type, {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, button: right ? 2 : 0, buttons, detail,
      pointerId: 1, pointerType: 'mouse', isPrimary: true,
    }))
  }
  for (let i = 1; i <= count; i++) {
    if (!target.isConnected) return '点击期间元素已脱离 DOM'
    const mouse = send('pointerdown', 0, right ? 2 : 1)
    if (!target.isConnected) return '按下后元素已脱离 DOM'
    if (mouse && send('mousedown', i, right ? 2 : 1)) {
      const focusable = target.closest('button,input,textarea,select,a[href],[tabindex],[contenteditable]')
      moveFocus(focusable)
    }
    if (!target.isConnected) return '按下后元素已脱离 DOM'
    send('pointerup', 0, 0)
    if (!target.isConnected) return '释放后元素已脱离 DOM'
    if (mouse) send('mouseup', i, 0)
    if (!target.isConnected) return '释放后元素已脱离 DOM'
    if (!force && target.closest(':disabled,[aria-disabled="true"]')) return '点击期间元素被禁用'
    send(right ? 'contextmenu' : 'click', i, 0)
  }
  if (count === 2 && target.isConnected) send('dblclick', 2, 0)
}
