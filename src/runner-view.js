import { el } from './ui.js'
import { desktop } from './api.js'

export function createRunnerView(side, main) {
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
panelHead.append(el('h2', null, '日志'), el('span', 'hint', '点一行展开或收起，点运行才执行，前置步骤会一起跑'))
const log = el('div', 'log')
const empty = el('p', 'empty', '勾选规格后点运行。')
log.append(empty)
const banner = el('p', 'banner')
panel.append(panelHead, banner, log)
const note = el('p', 'note', '默认使用 Tauri 自带的系统 WebView，也可以改选本机 Chrome 或 Firefox。WebView 只能拦截页面里的 fetch 和 XHR。不含组件测试、时间旅行和 Cypress Cloud。')
main.append(bar, metrics, panel, note)


return { brand, projectInput, baseInput, specs, specCount, allBtn, openBtn, exampleBtn, browserSelect, modeSelect, verifyBtn, runBtn, stopBtn, bar, passedCount, failedCount, status, statusCard, log, empty, banner }
}

export function renderSummary(log, summary, rowFor) {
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

