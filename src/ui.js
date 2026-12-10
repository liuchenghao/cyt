export function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text != null) node.textContent = text
  return node
}

export function button(text, action, className = '') {
  const node = el('button', className, text)
  node.type = 'button'
  if (action) node.addEventListener('click', action)
  return node
}

export function field(label, { tag = 'input', type = 'text', placeholder = '', rows = 4 } = {}) {
  const wrapper = el('label', 'form-field')
  const input = el(tag)
  if (tag === 'input') input.type = type
  if (tag === 'textarea') input.rows = rows
  input.placeholder = placeholder
  wrapper.append(el('span', null, label), input)
  return { wrapper, input }
}

export function notice() {
  const node = el('p', 'form-notice')
  node.setAttribute('role', 'status')
  return {
    node,
    set(message = '', kind = '') {
      node.textContent = String(message)
      node.className = `form-notice ${kind}`
    },
  }
}

export function option(value, text = value) {
  const node = el('option', null, text)
  node.value = value
  return node
}
