import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'vite'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function openBrowser(fixture, viewport) {
  const vite = await createServer({
    configFile: false, root: process.cwd(), logLevel: 'error',
    server: { host: '127.0.0.1', port: 0 },
  })
  await vite.listen()
  const profile = await mkdtemp(join(tmpdir(), 'cypress-ui-test-'))
  const executable = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const chrome = spawn(executable, ['--headless=new', '--disable-gpu', '--no-sandbox',
    '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
    ...(viewport ? [`--window-size=${viewport.width},${viewport.height}`] : []),
    `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' })
  const close = async () => {
    chrome.kill('SIGTERM')
    await vite.close()
    for (let i = 0; i < 20; i++) {
      try { await rm(profile, { recursive: true, force: true }); break }
      catch { await delay(50) }
    }
  }
  try {
    let port
    let spawnError
    chrome.on('error', (error) => { spawnError = error })
    for (let i = 0; i < 150; i++) {
      if (spawnError) throw spawnError
      try { port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); break }
      catch { await delay(50) }
    }
    if (!port) throw new Error('Chrome CDP 未启动；可通过 CHROME_BIN 指定 Chrome。')
    let page
    for (let i = 0; i < 150; i++) {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      page = tabs.find((tab) => tab.type === 'page' && tab.webSocketDebuggerUrl)
      if (page) break
      await delay(25)
    }
    if (!page) throw new Error('Chrome 已监听，但未创建可用页面。')
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let sequence = 0
    const pending = new Map()
    const exceptions = []
    ws.addEventListener('message', (message) => {
      const event = JSON.parse(message.data)
      if (event.method === 'Runtime.exceptionThrown') exceptions.push(event.params.exceptionDetails)
      const handler = pending.get(event.id)
      if (handler) { pending.delete(event.id); event.error ? handler.reject(event.error) : handler.resolve(event.result) }
    })
    function send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++sequence
        pending.set(id, { resolve, reject })
        ws.send(JSON.stringify({ id, method, params }))
      })
    }
    async function evaluate(expression) {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
      return result.result.value
    }
    async function waitFor(expression) {
      for (let i = 0; i < 200; i++) {
        if (await evaluate(expression)) return
        await delay(25)
      }
      throw new Error(`等待条件超时：${expression}\n${JSON.stringify(exceptions)}`)
    }
    await send('Page.enable')
    await send('Runtime.enable')
    const setViewport = ({width, height, deviceScaleFactor = 1}) => send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor, mobile: false})
    if (viewport) await setViewport(viewport)
    await send('Page.addScriptToEvaluateOnNewDocument', { source: fixture })
    const url = `http://127.0.0.1:${vite.httpServer.address().port}`
    await send('Page.navigate', { url })
    await waitFor('Boolean(document.querySelector(".workspace-nav"))')
    return { evaluate, waitFor, setViewport, captureScreenshot: async () => (await send('Page.captureScreenshot', {format:'png'})).data,
      exceptions, close: async () => { ws.close(); await close() } }
  } catch (error) { await close(); throw error }
}
