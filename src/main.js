import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'

const desktop = Boolean(window.__TAURI_INTERNALS__?.invoke)
const bridge = 'http://127.0.0.1:14721'

async function call(command, args) {
  if (desktop) return invoke(command, args)
  let response
  try {
    response = await fetch(`${bridge}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command, args: args ?? {} }),
    })
  } catch {
    throw new Error('命令通道没有就绪。请等 Cypress Tauri 窗口重新编译后再刷新这个页面。')
  }
  const body = await response.json()
  if (!body.ok) throw new Error(body.error || '调用失败')
  return body.data
}

const app = document.querySelector('#app')
const nodes = new Map()

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text != null) node.textContent = text
  return node
}

const shell = el('div', 'shell')
const side = el('aside', 'side')
const main = el('main', 'main')
shell.append(side, main)
app.replaceChildren(shell)

const brand = el('div', 'brand')
brand.append(el('div', 'mark', 'C'), el('div', 'brand-name', 'Cypress'))
const ver = el('span', 'ver', '16.3.0')
brand.append(ver)

const projectHead = el('div', 'side-label')
projectHead.append(el('span', null, '项目'))
const projectActions = el('div', 'row')
const openBtn = el('button', 'text', '打开')
const exampleBtn = el('button', 'text', '示例')
projectActions.append(openBtn, exampleBtn)
projectHead.append(projectActions)
const projectInput = el('input')
projectInput.readOnly = desktop
projectInput.placeholder = '选择 cypress.config.js 所在目录'
projectInput.setAttribute('aria-label', '项目目录')
const baseInput = el('input')
baseInput.placeholder = 'baseUrl，留空则自动'
baseInput.setAttribute('aria-label', 'baseUrl')

const specHead = el('div', 'side-label')
specHead.append(el('span', null, '规格'))
const specCount = el('span', 'count', '0')
const allBtn = el('button', 'text', '全选')
specHead.append(specCount, allBtn)
const specs = el('div', 'specs')
side.append(brand, projectHead, projectInput, baseInput, specHead, specs)

const bar = el('header', 'bar')
const browserSelect = el('select')
browserSelect.setAttribute('aria-label', '浏览器')
const modeSelect = el('select')
modeSelect.setAttribute('aria-label', '模式')
const headed = el('option', null, '交互')
headed.value = 'headed'
const headless = el('option', null, '无头')
headless.value = 'headless'
modeSelect.append(headed, headless)
const verifyBtn = el('button', null, '检查浏览器')
const runBtn = el('button', 'primary', '运行')
const stopBtn = el('button', null, '停止')
runBtn.disabled = true
stopBtn.disabled = true
bar.append(browserSelect, modeSelect, verifyBtn, runBtn, stopBtn)

const metrics = el('div', 'metrics')
const passed = el('div', 'metric')
const failed = el('div', 'metric')
const statusCard = el('div', 'metric')
const passedCount = el('b', null, '0')
const failedCount = el('b', null, '0')
const status = el('b', 'status', '空闲')
passed.append(passedCount, el('span', null, '通过'))
failed.append(failedCount, el('span', null, '失败'))
statusCard.append(status, el('span', null, '状态'))
metrics.append(passed, failed, statusCard)

const panel = el('section', 'panel')
const panelHead = el('div', 'panel-head')
panelHead.append(el('h2', null, '日志'))
const log = el('div', 'log')
const empty = el('p', 'empty', '勾选规格后点运行。')
log.append(empty)
const banner = el('p', 'banner')
panel.append(panelHead, banner, log)
const note = el('p', 'note', '默认使用 Tauri 自带的系统 WebView，也可以改选本机 Chrome 或 Firefox。WebView 只能拦截页面里的 fetch 和 XHR。不含组件测试、时间旅行和 Cypress Cloud。')
main.append(bar, metrics, panel, note)

const state = { project: null, running: false }

function setBanner(message, kind) {
  banner.textContent = message || ''
  banner.className = kind === 'ok' ? 'banner ok' : 'banner'
}

function setError(message) {
  setBanner(message, 'bad')
}

function setStatus(text, kind) {
  status.textContent = text
  statusCard.className = kind ? `metric ${kind}` : 'metric'
}

function syncRun() {
  const boxes = [...specs.querySelectorAll('input')]
  const selected = boxes.filter((input) => input.checked).length
  specCount.textContent = boxes.length ? `${selected}/${boxes.length}` : '0'
  allBtn.textContent = boxes.length && selected === boxes.length ? '取消' : '全选'
  if (!state.running) runBtn.disabled = selected === 0 || browserSelect.options.length === 0
}

function selectedSpecs() {
  return [...specs.querySelectorAll('input:checked')].map((input) => input.value)
}

function specParts(spec) {
  const parts = spec.split('/')
  const file = parts.pop() || spec
  return { file, dir: parts.join('/') }
}

function renderProject(info) {
  state.project = info
  projectInput.value = info.root
  projectInput.title = info.root
  if (!baseInput.value) baseInput.value = info.baseUrl || ''
  specs.replaceChildren()
  for (const spec of info.specs) {
    const row = el('label', 'spec')
    const input = el('input')
    input.type = 'checkbox'
    input.checked = true
    input.value = spec
    input.addEventListener('change', syncRun)
    const { file, dir } = specParts(spec)
    const name = el('span', 'spec-name')
    name.append(el('b', null, file), el('span', null, dir))
    row.append(input, name)
    specs.append(row)
  }
  syncRun()
  setError(info.specs.length ? '' : '没有找到规格')
}

function resetLog() {
  log.replaceChildren(empty)
  nodes.clear()
  passedCount.textContent = '0'
  failedCount.textContent = '0'
}

function rowFor(event, kind) {
  empty.remove()
  let node = nodes.get(event.id)
  if (!node) {
    node = el('div', kind)
    node.append(el('span', 'rail'), el('span', 'tag'), el('span', 'line'))
    nodes.set(event.id, node)
    log.append(node)
  }
  node.className = `${kind} ${event.status}`
  const quiet = kind === 'cmd' && event.status === 'passed'
  node.children[1].textContent = quiet ? '' : statusText(event.status)
  const text = event.phase === 'command'
    ? `${event.command || ''}${event.detail ? ' — ' + event.detail : ''}`
    : `${event.test || event.spec || ''}${event.detail ? ' — ' + event.detail : ''}`.trim()
  node.children[2].textContent = text
  log.scrollTop = log.scrollHeight
}

function statusText(status) {
  if (status === 'passed') return '通过'
  if (status === 'failed') return '失败'
  if (status === 'running') return '运行'
  return '信息'
}

async function loadInfo() {
  const info = await call('app_info')
  browserSelect.replaceChildren()
  for (const browser of info.browsers) {
    const option = el('option', null, browser.label || browser.name)
    option.value = browser.path
    browserSelect.append(option)
  }
  if (!info.browsers.length) setError('没有找到 Chrome 或 Firefox')
  syncRun()
}

allBtn.addEventListener('click', () => {
  const boxes = [...specs.querySelectorAll('input')]
  const check = boxes.some((input) => !input.checked)
  for (const input of boxes) input.checked = check
  syncRun()
})

async function choose(path) {
  const info = await call('open_project', { path })
  renderProject(info)
}

openBtn.addEventListener('click', async () => {
  setError('')
  let path = projectInput.value.trim()
  if (desktop) {
    const picked = await open({ directory: true })
    if (!picked) return
    path = picked
  }
  if (!path) {
    setError('先填写项目目录，或点示例')
    return
  }
  await choose(path).catch((error) => setError(String(error)))
})

exampleBtn.addEventListener('click', async () => {
  setError('')
  try {
    const path = await call('example_path')
    await choose(path)
  } catch (error) {
    setError(String(error))
  }
})

verifyBtn.addEventListener('click', async () => {
  const path = browserSelect.value
  if (!path) return
  setError('')
  try {
    const version = await call('verify_browser', { path })
    setBanner(version, 'ok')
  } catch (error) {
    setError(String(error))
  }
})

runBtn.addEventListener('click', async () => {
  if (!state.project || state.running) return
  state.running = true
  runBtn.disabled = true
  stopBtn.disabled = false
  resetLog()
  setError('')
  setStatus('运行中', 'running')
  try {
    const summary = await call('run_specs', {
      request: {
        project: state.project.root,
        specs: selectedSpecs(),
        browser: browserSelect.value,
        headless: modeSelect.value === 'headless',
        baseUrl: baseInput.value.trim() || null,
      },
    })
    passedCount.textContent = String(summary.passed)
    failedCount.textContent = String(summary.failed)
    showSummary(summary)
    setStatus(summary.failed ? '有失败' : '已通过', summary.failed ? 'bad' : 'good')
  } catch (error) {
    setError(String(error))
    setStatus('已中断', 'bad')
  } finally {
    state.running = false
    stopBtn.disabled = true
    syncRun()
  }
})

stopBtn.addEventListener('click', () => {
  call('stop_run').catch((error) => setError(String(error)))
})

function applyEvent(event) {
  if (!event) return
  if (event.phase === 'base' && event.detail) baseInput.value = event.detail
  if (event.phase === 'test') rowFor(event, 'case')
  if (event.phase === 'command') rowFor(event, 'cmd')
}

function showSummary(summary) {
  if (log.querySelector('.case')) return
  const tests = summary.tests || []
  if (!tests.length) {
    rowFor({
      id: 'summary-empty',
      status: summary.failed ? 'failed' : 'passed',
      phase: 'test',
      spec: '',
      test: summary.failed ? '运行失败' : '没有测试',
      detail: '',
    }, 'case')
    return
  }
  tests.forEach((test, index) => {
    rowFor({
      id: `summary-${index}`,
      status: test.status || 'failed',
      phase: 'test',
      spec: test.spec || '',
      test: test.name || test.spec || '未命名',
      detail: test.error || '',
    }, 'case')
  })
}

if (desktop) {
  listen('run://event', (message) => applyEvent(message.payload)).catch((error) => setError(String(error)))
} else {
  const source = new EventSource(`${bridge}/events`)
  source.onmessage = (message) => {
    try {
      applyEvent(JSON.parse(message.data))
    } catch {
      setError('运行日志无法解析')
    }
  }
}

loadInfo().catch((error) => setError(String(error)))
