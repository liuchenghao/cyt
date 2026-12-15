export function hrefFromSteps(steps = []) {
  for (const step of [...steps].reverse()) {
    const match = step.command?.match(/^(?:should|and)\s+(.+)$/s)
    if (!match) continue
    try {
      const args = JSON.parse(`[${match[1]}]`)
      if (args[0] === 'have.attr' && args[1] === 'href' && typeof args[2] === 'string') return args[2].trim()
    } catch { /* Ignore commands that do not contain literal JSON arguments. */ }
  }
  return ''
}

export function resolveHref(href, baseUrl) {
  let url
  try { url = new URL(href, baseUrl || undefined) }
  catch { throw new Error('链接目标无法解析，请确认项目 baseUrl 和 HTTP(S) 地址。') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 8192) {
    throw new Error('链接目标必须是无内嵌凭据的 HTTP(S) 地址（最多 8192 字符）。')
  }
  return url.href
}
