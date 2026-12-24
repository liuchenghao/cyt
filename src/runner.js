import { call, desktop, subscribe } from './api.js'
import { open } from '@tauri-apps/plugin-dialog'
import { el } from './ui.js'
import { createRunnerView, renderSummary, describeRun, renderTargetSummary, casesFromGroups, specParts, paintRow as paint, toggleRow as toggleFold } from './runner-view.js'
import { readRounds, runRounds, runRequestId } from './runner-rounds.js'
import { batchReport, showRunReport } from './run-reporting.js'
import { createOverrideStore } from './runner-overrides.js'

export function createRunner({ side, root, certificatePolicy, onAdjust, onReset, onProject, onState, onCases = () => {} }) {
const { brand, projectInput, baseInput, specs, specCount, allBtn, openBtn, exampleBtn, browserSelect, modeSelect, certificate, verifyBtn, roundsInput, runBtn, stopBtn, resetBtn, documentsBtn, reportView, documentsView, bar, passedCount, failedCount, status, statusCard, log, empty, banner } = createRunnerView(side, root, certificatePolicy)
const nodes = new Map()
const state = { project: null, running: false, paused: false, pinning: false, pinCursor: 0, pageBusy: false, round: 0, activeRunId: '', stopRequested: false, pauseRequested: false }
let pinGroup = null
const groups = new Map()
const pauseBtn = el('button', null, '暂停')
pauseBtn.disabled = true
stopBtn.parentElement.insertBefore(pauseBtn, stopBtn)
pauseBtn.addEventListener('click', () => {
  (state.paused ? resume() : pause()).catch((error) => setError(String(error)))
})
// 已实时计入通过/失败计数的用例 id，避免同一用例 running→passed 重复计。
const countedIds = new Set()
const specOverrides = createOverrideStore(() => state.project?.root || '')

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
  onState({ ...state })
  projectInput.readOnly = desktop || state.running || state.pageBusy
  openBtn.disabled = state.running || state.pageBusy
  exampleBtn.disabled = state.running || state.pageBusy
  certificate.setBusy(state.running || state.pageBusy)
  pauseBtn.disabled = !state.running || state.pageBusy || state.stopRequested || (state.pauseRequested && !state.paused)
  roundsInput.disabled = state.running || state.pageBusy
  resetBtn.disabled = state.running || state.pageBusy
  documentsBtn.disabled=!state.project||state.running||state.pageBusy
  browserSelect.disabled = state.running || state.pageBusy
  modeSelect.disabled = state.running || state.pageBusy
  baseInput.disabled = state.running || state.pageBusy
  stopBtn.disabled = !state.running || state.stopRequested
  pauseBtn.textContent = state.paused ? '继续运行' : '暂停'
  const boxes = [...specs.querySelectorAll('input')]
  const selected = boxes.filter((input) => input.checked).length
  specCount.textContent = boxes.length ? `${selected}/${boxes.length}` : '0'
  allBtn.textContent = boxes.length && selected === boxes.length ? '取消' : '全选'
  if (!state.running) runBtn.disabled = state.pageBusy || selected === 0 || browserSelect.options.length === 0
  for (const button of log.querySelectorAll('.run')) button.disabled = state.running || state.pageBusy || !button.parentElement.dataset.test
}

function selectedSpecs() {
  return [...specs.querySelectorAll('input:checked')].map((input) => input.value)
}

function renderProject(info) {
  const changed = state.project?.root !== info.root
  if (changed) resetLog()
  if (!baseInput.value || changed) baseInput.value = info.baseUrl || ''
  state.project = info
  projectInput.value = info.root
  projectInput.title = info.root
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
  onProject(info)
  setError(info.specs.length ? '' : '没有找到规格')
}

function resetLog() {
  log.replaceChildren(empty)
  nodes.clear()
  groups.clear()
  countedIds.clear()
  passedCount.textContent = '0'
  failedCount.textContent = '0'
  reportView.clear(); documentsView.clear()
}

function groupKey(event) {
  return `${event.spec || ''}\n${event.test || ''}`
}

function ensureGroup(event) {
  const key = groupKey(event)
  let group = groups.get(key)
  if (!group || group.dataset.round !== String(event.round || 0)) {
    group = el('div', 'group shut')
    group.dataset.round = String(event.round || 0)
    group.append(el('div', 'steps'))
    groups.set(key, group)
    log.append(group)
  }
  return group
}

function setGroupOpen(group, open) {
  if (!group) return
  group.classList.toggle('shut', !open)
  const fold = group.querySelector('.case .fold')
  if (!fold) return
  fold.textContent = open ? '▾' : '▸'
  fold.setAttribute('aria-expanded', open ? 'true' : 'false')
}

function rowFor(event, kind) {
  empty.remove()
  let node = nodes.get(event.id)
  if (!node) {
    node = el('div', kind)
    node.dataset.spec = event.spec || ''
    node.dataset.test = event.test || ''
    node.dataset.round = String(event.round || 0)
    const fold = el('button', 'fold', '▸')
    fold.type = 'button'
    fold.setAttribute('aria-label', kind === 'case' ? '展开或收起用例' : '展开或收起命令')
    fold.setAttribute('aria-expanded', 'false')
    fold.addEventListener('click', (ev) => {
      ev.stopPropagation()
      toggleFold(node, fold)
    })
    node.addEventListener('click', (ev) => {
      if (ev.target.closest('button')) return
      if (kind === 'case' && event.test) node.querySelector('.case-target').click()
      else toggleFold(node, fold)
    })
    const run = el('button', event.test ? 'run' : 'run idle', '运行')
    run.type = 'button'
    run.disabled = state.running || !event.test
    run.setAttribute('aria-label', kind === 'case' ? `运行用例 ${event.test}` : `运行到步骤 ${event.command}`)
    run.addEventListener('click', (ev) => {
      ev.stopPropagation()
      runTarget(event.spec, event.test, Number(node.dataset.index || 0), node.closest('.group')).catch(error => setError(String(error)))
    })
    const line = el(kind === 'case' && event.test ? 'button' : 'span', 'line')
    node.append(el('span', 'rail'), run, fold, el('span', 'tag'), line)
    if (kind === 'case' && event.test) {
      const adjust = el('button', 'ai-adjust', 'AI 调整')
      const select = (open = false) => {
        const steps = [...(node.parentElement.querySelectorAll('.cmd') || [])].map(row => ({
          index: Number(row.dataset.index), command: row.dataset.command || '',
        }))
        if (onAdjust({ spec: event.spec, test: event.test, steps }, open) === false) return
        log.querySelector('.case-target[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false')
        line.setAttribute('aria-pressed', 'true')
        setGroupOpen(node.parentElement, true)
      }
      line.type = 'button'
      line.classList.add('case-target')
      line.setAttribute('aria-pressed', 'false')
      line.addEventListener('click', () => select())
      adjust.type = 'button'
      adjust.setAttribute('aria-label', `AI 调整用例 ${event.test}`)
      adjust.addEventListener('click', (ev) => { ev.stopPropagation(); select(true) })
      node.append(adjust)
    }
    nodes.set(event.id, node)
    const group = ensureGroup(event)
    if (kind === 'case') {
      const steps = group.querySelector('.steps')
      group.insertBefore(node, steps)
      if (!event.test) fold.classList.add('idle')
    } else {
      const steps = group.querySelector('.steps')
      steps.append(node)
      node.dataset.index = String(steps.querySelectorAll('.cmd').length)
    }
  }
  paint(node, event, kind)
  if (kind === 'case') setGroupOpen(node.parentElement, event.status === 'running')
  if (!state.pinning) log.scrollTop = log.scrollHeight
}

async function runTarget(spec, test, command = 0, selectedGroup) {
  if (!state.project || state.running || state.pageBusy) return
  if (!spec || !test) return
  for (const item of log.querySelectorAll('.picked, .later, .running')) {
    item.classList.remove('picked', 'later', 'running')
  }
  const group = selectedGroup || groups.get(`${spec}\n${test}`)
  const mainRows = [...(group?.querySelectorAll('.cmd') || [])]
  const node = command > 0 ? mainRows[command - 1] : group?.querySelector('.case')
  node?.classList.add('picked')
  setGroupOpen(group, true)
  reportView.clear()
  state.running = true
  state.paused = false
  state.round = 0
  state.pauseRequested = false
  state.activeRunId = runRequestId()
  state.stopRequested = false
  pinGroup = group
  state.pinning = true
  state.pinCursor = 0
  runBtn.disabled = true
  stopBtn.disabled = false
  syncRun()
  setBanner(command > 0 ? `正在运行第 ${command} 步，前置步骤会一起执行` : '正在运行这一条，前置步骤会一起执行', 'ok')
  setStatus('运行中', 'running')
  try {
    const summary = await call('run_specs', {
      request: {
        project: state.project.root,
        specs: [spec],
        runId: state.activeRunId,
        ignoreCertificateErrors: certificate.input.checked,
        overrides: specOverrides.selected([spec]),
        browser: browserSelect.value,
        headless: modeSelect.value === 'headless',
        baseUrl: baseInput.value.trim() || null,
        untilSpec: spec,
        untilTest: test,
        untilCommand: command,
        keepOpen: modeSelect.value !== 'headless',
      },
    })
    showRunReport(reportView,summary.report,summary.reportError)
    if (command > 0 && !summary.cancelled && !summary.failed && !summary.interruption) {
      for (const row of mainRows) {
        if (Number(row.dataset.index || '-1') > command) row.classList.add('later')
      }
    }
    const counts = renderTargetSummary(log, summary, { spec, test, row: group?.querySelector('.case') }, paint)
    passedCount.textContent = String(counts.passed)
    failedCount.textContent = String(counts.failed)
    const outcome = summary.interruption ? {label:'已中断',message:summary.interruption,kind:'bad'} : describeRun(summary, command)
    setBanner(outcome.message, outcome.kind)
    setStatus(outcome.label, outcome.kind === 'ok' ? 'good' : outcome.kind)
    return summary
  } catch (error) {
    setError(String(error))
    setStatus('已中断', 'bad')
    throw error
  } finally {
    state.running = false
    state.paused = false
    state.pinning = false
    state.pauseRequested = false
    pinGroup = null
    state.activeRunId = ''
    stopBtn.disabled = true
    syncRun()
  }
}

function applyPin(event) {
  if (event.phase === 'test') {
    const group = pinGroup || groups.get(groupKey(event))
    const row = group?.querySelector('.case')
    if (!row) return
    paint(row, event, 'case')
    setGroupOpen(group, true)
    return
  }
  if (event.phase !== 'command') return
  const group = pinGroup || groups.get(groupKey(event))
  const rows = group ? [...group.querySelectorAll('.cmd')] : []
  if (event.status === 'running') {
    const row = rows[state.pinCursor]
    state.pinCursor += 1
    if (row) paint(row, event, 'cmd')
    return
  }
  const row = rows[Math.max(state.pinCursor - 1, 0)]
  if (row) paint(row, event, 'cmd')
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
  if (!state.project || state.running || state.pageBusy) return
  let rounds
  try { rounds = readRounds(roundsInput.value) } catch (error) { setError(String(error)); return }
  const selected = selectedSpecs()
  const request = { project: state.project.root, specs: selected, overrides: specOverrides.selected(selected),
    ignoreCertificateErrors: certificate.input.checked, browser: browserSelect.value,
    headless: modeSelect.value === 'headless', baseUrl: baseInput.value.trim() || null, keepOpen: modeSelect.value !== 'headless' }
  state.running = true
  state.paused = false
  state.stopRequested = false
  state.pauseRequested = false
  resetLog()
  setError('')
  setStatus('运行中', 'running')
  syncRun()
  try {
    const result = await runRounds({ rounds, request, shouldStop: () => state.stopRequested,
      run: request => call('run_specs', { request }),
      async onStart({ round, count, runId }) {
        while (state.pauseRequested && !state.stopRequested) await new Promise(resolve => setTimeout(resolve, 20))
        if (state.stopRequested) return
        state.round = round; state.activeRunId = runId
        if (count > 1) { empty.remove(); log.append(el('h3', 'round-heading', `第 ${round} / ${count} 轮`)) }
        setBanner(count > 1 ? `正在运行第 ${round} / ${count} 轮` : '', 'ok')
      },
      onComplete({ round, result, summary }) {
        passedCount.textContent = String(summary.passed); failedCount.textContent = String(summary.failed)
        renderSummary(log, result, rowFor, round)
        state.activeRunId = ''
      },
    })
    if (!result.interrupted) { passedCount.textContent = String(result.summary.passed); failedCount.textContent = String(result.summary.failed) }
    const reporting=await batchReport(state.project.root,result)
    showRunReport(reportView,reporting.report,reporting.error)
    const outcome = result.interruption ? {label:'已中断',message:result.interruption,kind:'bad'} : describeRun(result.summary)
    const progress = rounds > 1 ? `已完成 ${result.completed} / ${rounds} 轮。` : ''
    setBanner(progress + outcome.message, outcome.kind)
    setStatus(outcome.label, outcome.kind === 'ok' ? 'good' : outcome.kind)
  } catch (error) { setError(String(error)); setStatus('已中断', 'bad') }
  finally { state.running = false; state.paused = false; state.pauseRequested = false; state.activeRunId = ''; syncRun() }
})

stopBtn.addEventListener('click', () => {
  state.stopRequested = true
  syncRun()
  call('stop_run').catch((error) => setError(String(error)))
})

documentsBtn.addEventListener('click',async()=>{
  if(documentsBtn.disabled)return
  state.pageBusy=true;syncRun()
  try {const result=await call('generate_project_documents',{project:state.project.root});documentsView.show(result.artifacts,result.directory);documentsView.root.open=true;setBanner(`项目文档已保存：${result.directory}`,'ok')}
  catch(error){setError(String(error))}
  finally{state.pageBusy=false;syncRun()}
})

resetBtn.addEventListener('click', () => {
  if (state.running || state.pageBusy || onReset?.() === false) return
  resetLog()
  state.round = 0; state.activeRunId = ''; state.stopRequested = false; state.paused = false; state.pauseRequested = false
  roundsInput.value = '1'
  setError(''); setStatus('空闲'); syncRun(); onCases()
})

function applyEvent(event) {
  if (!event || event.runId && event.runId !== state.activeRunId) return
  event = { ...event, id: state.round ? `${state.round}:${event.id}` : event.id, round: state.round }
  if (event.phase === 'base' && event.detail) baseInput.value = event.detail
  if (state.pinning) {
    applyPin(event)
    return
  }
  if (event.phase === 'test') {
    rowFor(event, 'case')
    countTest(event)
    onCases()
  }
  if (event.phase === 'command') { rowFor(event, 'cmd'); onCases() }
}

// Terminal events count once; the completed summary stays authoritative.
function countTest(event) {
  const status = event.status
  if (status !== 'passed' && status !== 'failed') return
  if (countedIds.has(event.id)) return
  countedIds.add(event.id)
  if (status === 'passed') {
    passedCount.textContent = String(Number(passedCount.textContent) + 1)
  } else {
    failedCount.textContent = String(Number(failedCount.textContent) + 1)
  }
}


subscribe('run://event', applyEvent, setError)

loadInfo().catch((error) => setError(String(error)))

async function pause() {
  if (!state.running || state.paused) return
  state.pauseRequested = true
  syncRun()
  try { await call('pause_run') } catch (error) { state.pauseRequested = false; syncRun(); throw error }
  if (state.running && !state.stopRequested) {
    state.paused = true
    setStatus('已暂停', 'running')
    setBanner('运行已暂停，可调整用例；点击继续运行恢复。', 'ok')
    syncRun()
  }
}

async function resume() {
  if (!state.running || !state.paused) return
  await call('resume_run')
  state.paused = false
  state.pauseRequested = false
  setStatus('运行中', 'running')
  setBanner('已继续运行', 'ok')
  syncRun()
}

function rerun({ spec, test }) {
  if (state.running || state.pageBusy) throw new Error('请先结束当前运行或页面跳转，再重跑此用例。')
  const row = [...log.querySelectorAll('.case')].find((node) => node.dataset.spec === spec && node.dataset.test === test)
  if (!row) throw new Error('该用例尚无运行记录，请先运行对应规格。')
  return runTarget(spec, test, 0)
}

return {
  getContext: () => ({ ...state, project: state.project?.root || '', specs: state.project?.specs || [], baseUrl: baseInput.value.trim() || state.project?.baseUrl || '', browser: browserSelect.value }),
  getOverride: specOverrides.get, setOverride: specOverrides.set, restoreOverride: specOverrides.restore,
  pause, resume, rerun, notice: setBanner,
  setPageBusy: value => { state.pageBusy = value; syncRun() },
  openProject: async path => {
    if (state.running || state.pageBusy) throw new Error('请先结束当前运行或页面跳转，再打开生成的项目。')
    await choose(path)
  },
  refreshProject: async () => {
    if (!state.project) return
    const selected = new Set(selectedSpecs())
    const previous = new Set(state.project.specs)
    await choose(state.project.root)
    for (const input of specs.querySelectorAll('input')) input.checked = !previous.has(input.value) || selected.has(input.value)
    syncRun()
  },
  getCases: () => casesFromGroups(groups),
}

}
