import { el } from './ui.js'
import { desktop } from './api.js'
import { createCertificateSwitch } from './certificate-switch.js'
import { createArtifactsView } from './artifacts-view.js'
import metadata from '../package.json'

export function createRunnerView(side, main, certificatePolicy) {
const brand = el('div', 'brand')
const mark = el('img', 'mark')
mark.src = new URL('./assets/ttt-icon.png', import.meta.url).href
mark.alt = 'ttt'
brand.append(mark, el('div', 'brand-name', 'ttt'))
const ver = el('span', 'ver', metadata.version)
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
const sourceTabs=el('div','round-tabs source-round-tabs')
sourceTabs.setAttribute('role','group');sourceTabs.setAttribute('aria-label','用例轮次')
const sourceHint=el('p','muted round-source-hint')
sourceHint.hidden=true
side.append(brand, projectHead, projectInput, baseInput, specHead, sourceTabs, sourceHint, specs)

const bar = el('header', 'bar')
const engineSelect = el('select', 'runner-engine')
engineSelect.setAttribute('aria-label', '运行器')
for (const [value, label] of [['rust','Rust'], ['cypress','官方 Cypress']]) {
  const option = el('option', null, label)
  option.value = value
  engineSelect.append(option)
}
const engineNotice = el('p', 'muted', '请运行可信项目。官方 Cypress 会加载磁盘上的规格、配置和插件，并按配置生成产物。轮后 AI 只能复盘报告；不支持单步或会话覆盖。')
engineNotice.hidden = true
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
const resetBtn = el('button', null, '重置')
const documentsBtn = el('button', null, '生成项目文档')
documentsBtn.disabled=true
const roundsInput = el('input')
roundsInput.type = 'number'
roundsInput.min = '1'; roundsInput.max = '100'; roundsInput.step = '1'; roundsInput.value = '1'
roundsInput.setAttribute('aria-label', '测试轮次')
roundsInput.title = '整批运行轮次：1 到 100，单用例或步骤定位仍运行一次'
const roundsField = el('label', 'run-rounds')
roundsField.append(el('span', null, '测试轮次'), roundsInput)
const autoQa=el('input')
autoQa.type='checkbox';autoQa.checked=true;autoQa.setAttribute('role','switch');autoQa.setAttribute('aria-label','每轮后 AI 探索与迭代')
autoQa.setAttribute('aria-checked','true');autoQa.addEventListener('change',()=>autoQa.setAttribute('aria-checked',String(autoQa.checked)))
const autoQaLabel=el('label','check-label auto-qa')
autoQaLabel.title='每测试完一轮，先由 setup-test-qa 与 AI 生成探索记录、测试点和新用例草案，再进入下一轮。关闭时仅执行测试。'
autoQaLabel.append(autoQa,el('span',null,'每轮探索与迭代'))
runBtn.disabled = true
stopBtn.disabled = true
const certificate = createCertificateSwitch(certificatePolicy)
const browserControls = el('div', 'runner-options')
const runControls = el('div', 'runner-actions')
if (desktop) browserControls.append(engineSelect)
browserControls.append(browserSelect, modeSelect, certificate.root, verifyBtn)
runControls.append(roundsField, autoQaLabel, runBtn, stopBtn, documentsBtn, resetBtn)
bar.append(browserControls, runControls)
const header = el('div', 'runner-header')
header.append(bar, certificate.warning, engineNotice)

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
panelHead.append(el('h2', null, '日志'), el('span', 'hint', '点用例切换选择，点 AI 调整打开面板；小三角展开或收起，点运行才执行'))
const log = el('div', 'log')
const empty = el('p', 'empty', '勾选规格后点运行。')
log.append(empty)
const banner = el('p', 'banner')
banner.setAttribute('role','status');banner.setAttribute('aria-live','polite')
const reportView=createArtifactsView('测试报告（Markdown / HTML）')
const documentsView=createArtifactsView('项目文档与流程图')
const resultTabs=el('div','round-tabs result-round-tabs')
resultTabs.setAttribute('role','group');resultTabs.setAttribute('aria-label','结果轮次')
const iterationHost=el('div','round-iteration-host')
iterationHost.hidden=true
panel.append(panelHead, resultTabs, reportView.root, documentsView.root, iterationHost, log)
const footer=el('footer','runner-status-footer')
footer.append(banner)
main.append(header, metrics, panel, footer)


return { brand, projectInput, baseInput, specs, specCount, allBtn, openBtn, exampleBtn, engineSelect, engineNotice, browserSelect, modeSelect, certificate, verifyBtn, roundsInput,autoQa,runBtn, stopBtn, resetBtn, documentsBtn, reportView, documentsView, sourceTabs,sourceHint,resultTabs,iterationHost,bar, passedCount, failedCount, status, statusCard, log, empty, banner }
}

export function specParts(spec) {
  const parts=spec.split('/')
  const file=parts.pop() || spec
  return {file,dir:parts.join('/')}
}

export function toggleRow(node, fold) {
  if (node.classList.contains('case')) {
    const group = node.parentElement
    const shut = group.classList.toggle('shut')
    fold.textContent = shut ? '▸' : '▾'
    fold.setAttribute('aria-expanded', shut ? 'false' : 'true')
    return
  }
  const open = node.classList.toggle('open')
  node.classList.toggle('clamp', !open)
  fold.textContent = open ? '▾' : '▸'
  fold.setAttribute('aria-expanded', open ? 'true' : 'false')
}

export function paintRow(node, event, kind) {
  for (const name of ['passed', 'failed', 'running', 'pinned', 'cancelled', 'info']) node.classList.remove(name)
  node.classList.add(event.status || 'info')
  node.querySelector('.tag').textContent = statusText(event.status)
  const text = event.phase === 'command'
    ? `${event.attempt>1 ? `第 ${event.attempt} 次 · ` : ''}${event.command || ''}${event.detail ? ' — ' + event.detail : ''}`
    : `${event.test || event.spec || ''}${event.detail ? ' — ' + event.detail : ''}`.trim()
  node.querySelector('.line').textContent = text
  node.querySelector('.line').title = text
  if (kind !== 'cmd') return
  node.dataset.command = event.command || ''
  const long = text.length > 88
  const fold = node.querySelector('.fold')
  fold.classList.toggle('idle', !long)
  if (!long) { node.classList.remove('clamp', 'open'); return }
  if (!node.classList.contains('open')) {
    node.classList.add('clamp')
    fold.textContent = '▸'
    fold.setAttribute('aria-expanded', 'false')
  }
}

export function casesFromGroups(groups) {
  return [...groups.entries()].flatMap(([key, group]) => {
    const separator = key.indexOf('\n')
    const spec = key.slice(0, separator)
    const test = key.slice(separator + 1)
    if (!test) return []
    return [{ spec, test, steps: [...group.querySelectorAll('.cmd:not([data-retry])')].map(row => ({
      index: Number(row.dataset.index), command: row.dataset.command || '',
    })) }]
  })
}

export function statusText(status) {
  if (status === 'passed') return '通过'
  if (status === 'failed') return '失败'
  if (status === 'running') return '运行'
  if (status === 'pinned') return '停下'
  if (status === 'cancelled') return '已停止'
  if (status === 'pending') return '未执行'
  if (status === 'skipped') return '跳过'
  return '信息'
}

export function describeRun(summary, command = 0) {
  if (summary.cancelled) return { label: '已停止', message: '运行已停止，用例未完成。', kind: '' }
  const failure = summary.tests?.find(test => test.status === 'failed')
  if (summary.failed || failure) return {
    label: '有失败', message: `运行失败：${failure?.error || '请查看运行日志中的失败步骤。'}`, kind: 'bad',
  }
  if (summary.tests?.some(test => test.status === 'pinned')) return {
    label: '已停下', message: command > 0 ? `已停在第 ${command} 步，用例尚未执行完成。` : '用例已停下，尚未执行完成。', kind: '',
  }
  const unstable = summary.tests?.filter(test=>test.flaky).length || 0
  if (unstable) return { label: '重试后通过', message: `通过 ${summary.passed} 条，其中 ${unstable} 条重试后通过（不稳定）。`, kind: '' }
  if (summary.passed) return { label: '已通过', message: `运行通过：${summary.passed} 条用例通过。`, kind: 'ok' }
  return { label: '无结果', message: '没有已完成的用例，请查看运行日志。', kind: '' }
}

export function renderTargetSummary(log, summary, target, paint) {
  const row = target.row || [...log.querySelectorAll('.case')].reverse().find(node => node.dataset.spec === target.spec && node.dataset.test === target.test)
  const result = summary.tests?.find(test => test.spec === target.spec && test.name === target.test) || summary.tests?.[0]
  if (row) paint(row, {
    phase: 'test', spec: target.spec, test: target.test, command: '',
    status: summary.cancelled ? 'cancelled' : result?.status || (summary.failed ? 'failed' : 'info'),
    detail: summary.cancelled ? '已停止' : result?.error || '',
  }, 'case')
  return { passed: log.querySelectorAll('.case.passed').length, failed: log.querySelectorAll('.case.failed').length }
}

export function renderSummary(log, summary, rowFor, round = 0) {
  if (round ? log.querySelector(`.case[data-round="${round}"]`) : log.querySelector('.case')) return
  const tests = summary.tests || []
  if (!tests.length) {
    rowFor({
      id: `summary-${round}-empty`, round,
      status: summary.interruption ? 'failed' : summary.cancelled ? 'cancelled' : summary.failed ? 'failed' : 'info',
      phase: 'test',
      spec: '',
      test: summary.interruption ? '运行中断' : summary.cancelled ? '运行已停止' : summary.failed ? '运行失败' : '没有测试',
      detail: summary.interruption || '',
    }, 'case')
    return
  }
  tests.forEach((test, index) => {
    rowFor({
      id: `summary-${round}-${index}`, round,
      status: test.status || 'failed',
      phase: 'test',
      spec: test.spec || '',
      test: test.name || test.spec || '未命名',
      detail: test.flaky ? '重试后通过（不稳定）' : test.error || '',
    }, 'case')
  })
}

