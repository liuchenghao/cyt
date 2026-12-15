export function parsePageSnapshot(text) {
  if (typeof text !== 'string' || text.length > 200000) throw new Error('页面探测结果超过允许长度。')
  let value
  try { value = JSON.parse(text) } catch { throw new Error('页面探测结果必须是有效 JSON。') }
  if (!value || Array.isArray(value) || typeof value !== 'object'
    || typeof value.url !== 'string' || typeof value.title !== 'string'
    || typeof value.html !== 'string' || !value.html.trim()) throw new Error('探测结果需要 url、title 和非空 html 字段。')
  let url
  try { url = new URL(value.url) } catch { throw new Error('探测结果的 url 必须是有效 HTTP(S) 地址。') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('探测结果的 url 必须是无内嵌凭据的 HTTP(S) 地址。')
  if (value.html.length > 60000 || value.title.length > 2000 || JSON.stringify(value).length > 200000) throw new Error('页面探测结果超过允许长度。')
  if (value.links != null && (!Array.isArray(value.links) || value.links.length > 60
    || value.links.some(link => !link || typeof link.text !== 'string' || typeof link.url !== 'string'
      || link.text.length > 2000 || link.url.length > 8192))) throw new Error('links 最多包含 60 个带 text 和 url 的链接。')
  return { url: url.href, title: value.title, html: value.html, links: value.links || [],
    ...(typeof value.readyState === 'string' ? { readyState: value.readyState } : {}), edited: true }
}
