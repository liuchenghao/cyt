import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

export const desktop = Boolean(window.__TAURI_INTERNALS__?.invoke)
const bridge = 'http://127.0.0.1:14721'
const handlers = new Map()
let source

export async function call(command, args) {
  if (desktop) return invoke(command, args)
  let response
  try {
    response = await fetch(`${bridge}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command, args: args ?? {} }),
    })
  } catch {
    throw new Error('命令通道没有就绪。请等 Cypress Tauri 窗口启动后再刷新。')
  }
  if (!response.ok) throw new Error(`命令通道响应失败 (${response.status})`)
  const body = await response.json()
  if (!body.ok) throw new Error(body.error || '调用失败')
  return body.data
}

// Keep one browser event stream for both runner and AI subscribers.
export function subscribe(name, handler, onError = console.error) {
  if (desktop) {
    let disposed = false
    let unlisten
    listen(name, (message) => handler(message.payload)).then((dispose) => {
      if (disposed) dispose()
      else unlisten = dispose
    }).catch(onError)
    return () => { disposed = true; unlisten?.() }
  }
  const subscribers = handlers.get(name) || new Set()
  subscribers.add(handler)
  handlers.set(name, subscribers)
  if (!source) {
    source = new EventSource(`${bridge}/events`)
    source.onmessage = (message) => {
      try {
        const data = JSON.parse(message.data)
        const event = data.event || (data.phase ? 'run://event' : 'ai-event')
        for (const callback of handlers.get(event) || []) callback(data.payload ?? data.data ?? data)
      } catch (error) { onError(`日志无法解析：${error}`) }
    }
    source.addEventListener('ai-event', (message) => {
      try {
        for (const callback of handlers.get('ai-event') || []) callback(JSON.parse(message.data))
      } catch (error) { onError(`AI 日志无法解析：${error}`) }
    })
    source.onerror = () => onError('事件通道已断开，正在重连。')
  }
  return () => subscribers.delete(handler)
}
