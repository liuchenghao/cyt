import { el } from './ui.js'

export function createCertificateSwitch() {
  const root = el('div', 'certificate-policy')
  const label = el('label', 'check-label')
  const input = el('input')
  input.type = 'checkbox'
  input.setAttribute('role', 'switch')
  input.setAttribute('aria-label', '忽略 HTTPS 证书错误')
  label.append(input, el('span', null, '忽略 HTTPS 证书错误'))
  const warning = el('p', 'muted certificate-warning', '仅用于可信测试环境。已关闭此连接的证书校验；切换后重建测试窗口，可能需要重新登录。')
  warning.hidden = true
  input.addEventListener('change', () => { warning.hidden = !input.checked })
  root.append(label, warning)
  return { root, input }
}
