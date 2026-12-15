import { el } from './ui.js'

export function createCertificatePolicy() {
  let enabled = false
  const locks = new Set()
  const listeners = new Set()
  const notify = () => { for (const listener of listeners) listener(enabled, locks.size > 0) }
  return {
    subscribe(listener) { listeners.add(listener); listener(enabled, locks.size > 0) },
    set(value) {
      if (locks.size || enabled === value) return
      enabled = value
      notify()
    },
    setBusy(owner, busy) {
      if (locks.has(owner) === busy) return
      if (busy) locks.add(owner)
      else locks.delete(owner)
      notify()
    },
  }
}

export function createCertificateSwitch(policy = createCertificatePolicy()) {
  const root = el('div', 'certificate-policy')
  const label = el('label', 'check-label')
  const input = el('input')
  input.type = 'checkbox'
  input.setAttribute('role', 'switch')
  input.setAttribute('aria-label', '忽略 HTTPS 证书错误')
  label.append(input, el('span', null, '忽略 HTTPS 证书错误'))
  const warning = el('p', 'muted certificate-warning', '仅用于可信测试环境。当前会话的页面探测和测试运行均忽略证书错误；切换后重建测试窗口，可能需要重新登录。')
  const changes = new Set()
  let previous = false
  policy.subscribe((enabled, locked) => {
    input.checked = enabled
    input.disabled = locked
    warning.hidden = !enabled
    if (previous !== enabled) {
      previous = enabled
      for (const change of changes) change()
    }
  })
  input.addEventListener('change', () => { policy.set(input.checked) })
  root.append(label, warning)
  return { root, input, warning, setBusy: busy => policy.setBusy(input, busy), onChange: change => changes.add(change) }
}
