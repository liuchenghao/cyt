import { call, desktop, subscribe } from './api.js'
import { open } from '@tauri-apps/plugin-dialog'
import { el } from './ui.js'
import { createRunnerView, renderSummary, describeRun, renderTargetSummary, casesFromGroups, specParts, paintRow as paint, toggleRow as toggleFold } from './runner-view.js'
import { readRounds, runRounds, runRequestId } from './runner-rounds.js'
import { batchReport, showRunReport } from './run-reporting.js'
import { createOverrideStore } from './runner-overrides.js'
import { createRoundIteration } from './round-iteration.js'

export function createRunner({ side, root, certificatePolicy, onAdjust, onReset, onProject, onState, onCases = () => {} }) {
const { brand, projectInput, baseInput, specs, specCount, allBtn, openBtn, exampleBtn, engineSelect, engineNotice, browserSelect, modeSelect, certificate, verifyBtn, roundsInput,autoQa,runBtn, stopBtn, resetBtn, documentsBtn, reportView, documentsView, sourceTabs,sourceHint,resultTabs,iterationHost,bar, passedCount, failedCount, status, statusCard, log, empty, banner } = createRunnerView(side, root, certificatePolicy)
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
const history=[]
let selectedRound=null
let currentSelection=new Set()
let aggregateReport=null,aggregateError='',aggregateOutcome=null
let manualResult=null
let runnerApi
let installedBrowsers = []
const official = () => engineSelect.value === 'cypress'
const nodeTasks = () => engineSelect.value === 'rust-node'
const cypressInstall = el('button',null,'安装 Cypress')
cypressInstall.type='button';cypressInstall.hidden=true
cypressInstall.setAttribute('aria-label','使用软件自带 Node 安装 Cypress')
engineNotice.after(cypressInstall)
let cypressInstallId=''
subscribe('ai-event',event=>{
  if(event.type==='cypress-install' && cypressInstallId && event.id===cypressInstallId) {
    const line=String(event.text || '').replace(/\x1b\[[0-9;]*m/g,'').trim().split(/\r?\n/).filter(Boolean).at(-1)
    if(line)setBanner(`正在安装 Cypress：${line.slice(0,350)}`,'ok')
  }
})
cypressInstall.addEventListener('click',async()=>{
  if(!state.project || state.running || state.pageBusy)return
  state.pageBusy=true;cypressInstall.disabled=true;cypressInstallId=runRequestId();syncRun()
  setBanner('正在使用软件自带 Node 安装 Cypress，首次下载可能需要几分钟…','ok')
  try {
    const result=await call('ai_cypress_install',{request:{project:state.project.root,id:cypressInstallId}})
    if(!result?.ready)throw new Error(result?.message || 'Cypress 安装后尚未就绪')
    cypressInstall.hidden=true
    setBanner(`Cypress ${result.version} 安装并验证完成，请点击「运行」。`,'ok')
  } catch(error) {setError(String(error))}
  finally {state.pageBusy=false;cypressInstall.disabled=false;cypressInstallId='';syncRun()}
})

function historySummary() {
  return {passed:history.reduce((sum,item)=>sum+(item.result?.passed || 0),0),
    failed:history.reduce((sum,item)=>sum+(item.result?.failed || 0),0),
    cancelled:history.some(item=>item.result?.cancelled || item.stopped),tests:history.flatMap(item=>item.result?.tests || [])}
}

function historyOutcome() {
  const interrupted=history.find(item=>item.result?.interruption)
  return interrupted ? {label:'含中断',message:`第 ${interrupted.round} 轮中断：${interrupted.result.interruption}`,kind:'bad'} : describeRun(historySummary())
}

function renderTabs() {
  for(const tabs of [sourceTabs,resultTabs]) {
    const focused=tabs.contains(document.activeElement) ? document.activeElement?.dataset.round : null
    const direction=tabs.contains(document.activeElement) ? document.activeElement?.dataset.direction : null
    const entries=[{round:null},...history]
    const selectedIndex=entries.findIndex(entry=>entry.round===selectedRound)
    const list=el('div','round-tab-list')
    list.setAttribute('role','tablist');list.setAttribute('aria-label',tabs.getAttribute('aria-label'))
    tabs.replaceChildren()
    for(const entry of entries) {
      const tab=el('button',null,entry.round==null?'当前':`第 ${entry.round} 轮`)
      tab.type='button';tab.setAttribute('role','tab');tab.dataset.round=entry.round ?? 'current'
      tab.setAttribute('aria-selected',String(selectedRound===entry.round))
      tab.tabIndex=selectedRound===entry.round?0:-1
      tab.disabled=state.running||state.pageBusy
      tab.addEventListener('click',()=>selectRound(entry.round))
      list.append(tab)
    }
    const previous=el('button','round-arrow','‹'),next=el('button','round-arrow','›')
    for(const [arrow,step,label] of [[previous,-1,'上一轮'],[next,1,'下一轮']]) {
      arrow.type='button';arrow.dataset.direction=String(step)
      arrow.setAttribute('aria-label',label);arrow.title=label
      arrow.hidden=entries.length<2
      arrow.dataset.unavailable=String(selectedIndex+step<0||selectedIndex+step>=entries.length)
      arrow.disabled=state.running||state.pageBusy||arrow.dataset.unavailable==='true'
      arrow.addEventListener('click',()=>selectRound(entries[selectedIndex+step].round))
    }
    tabs.append(previous,list,next)
    list.onkeydown=event=>{
      const buttons=[...list.querySelectorAll('[role="tab"]')]
      const index=buttons.indexOf(document.activeElement)
      const target=event.key==='ArrowRight'?(index+1)%buttons.length:event.key==='ArrowLeft'?(index+buttons.length-1)%buttons.length:event.key==='Home'?0:event.key==='End'?buttons.length-1:null
      if(target==null||buttons[target].disabled)return
      event.preventDefault();buttons[target].click();tabs.querySelector(`[data-round="${buttons[target].dataset.round}"]`)?.focus({preventScroll:true})
    }
    if(focused!=null)tabs.querySelector(`[data-round="${focused}"]`)?.focus({preventScroll:true})
    else if(direction!=null)tabs.querySelector(`[data-direction="${direction}"]`)?.focus({preventScroll:true})
    const revealSelected=()=>{
      const active=list.querySelector('[aria-selected="true"]')
      if(!active)return
      const left=active.offsetLeft
      if(left<list.scrollLeft)list.scrollLeft=left
      else if(left+active.offsetWidth>list.scrollLeft+list.clientWidth)list.scrollLeft=left+active.offsetWidth-list.clientWidth
    }
    requestAnimationFrame(revealSelected)
    tabs.roundResizeObserver?.disconnect()
    tabs.roundResizeObserver=new ResizeObserver(revealSelected)
    tabs.roundResizeObserver.observe(list)
  }
}

function renderSpecs() {
  specs.replaceChildren()
  const entry=history.find(item=>item.round===selectedRound)
  const paths=entry?.specs || state.project?.specs || []
  sourceHint.hidden=!entry
  sourceHint.textContent=entry?`第 ${entry.round} 轮 · 运行时用例版本`:''
  for(const spec of paths) {
    const row=el('label','spec'),input=el('input')
    input.type='checkbox';input.value=spec;input.checked=entry?true:currentSelection.has(spec)
    input.disabled=Boolean(entry)||state.running||state.pageBusy
    input.addEventListener('change',()=>{if(input.checked)currentSelection.add(spec);else currentSelection.delete(spec);syncRun()})
    const {file,dir}=specParts(spec),name=el('span','spec-name')
    name.append(el('b',null,file),el('span',null,dir))
    if(!entry&&specOverrides.get(spec))name.append(el('span','spec-version','已调整 · 下轮生效'))
    row.append(input,name)
    if(entry)row.addEventListener('click',()=>entry.iteration?.showSource(spec))
    specs.append(row)
  }
}

function selectRound(round) {
  if(state.running||state.pageBusy)return
  if(selectedRound==null)currentSelection=new Set(selectedSpecs())
  selectedRound=round
  const entry=history.find(item=>item.round===round)
  for(const node of log.children)if(node.dataset.round)node.hidden=round!=null&&Number(node.dataset.round)!==round
  renderSpecs();renderTabs()
  if(entry) {
    showRunReport(reportView,entry.report,entry.error)
    iterationHost.replaceChildren(entry.iteration?.root || el('p','muted','此轮尚未取得报告。'))
    iterationHost.hidden=false
    passedCount.textContent=String(entry.result?.passed || 0);failedCount.textContent=String(entry.result?.failed || 0)
    const outcome=entry.result?.interruption?{label:'已中断',message:entry.result.interruption,kind:'bad'}:describeRun(entry.result || {tests:[]},entry.command || 0)
    setStatus(outcome.label,outcome.kind==='ok'?'good':outcome.kind);setBanner(`第 ${entry.round} 轮：${outcome.message}`,outcome.kind,entry)
  } else {
    const latest=history[history.length-1]
    iterationHost.replaceChildren(...(!manualResult&&latest?.iteration?[latest.iteration.root]:[]));iterationHost.hidden=Boolean(manualResult)||!latest?.iteration
    showRunReport(reportView,manualResult?.report || (!manualResult ? aggregateReport : null),manualResult?.error || (!manualResult ? aggregateError : ''))
    passedCount.textContent=String(manualResult ? manualResult.passed : history.reduce((sum,item)=>sum+(item.result?.passed || 0),0))
    failedCount.textContent=String(manualResult ? manualResult.failed : history.reduce((sum,item)=>sum+(item.result?.failed || 0),0))
    const outcome=manualResult?.outcome || aggregateOutcome
    if(outcome){setStatus(outcome.label,outcome.kind==='ok'?'good':outcome.kind);setBanner(outcome.message,outcome.kind,manualResult ? null : firstFailedRound())}
  }
  syncRun();onCases()
}

function finishRound(entry,result) {
  entry.result=JSON.parse(JSON.stringify({...result,report:undefined}))
  entry.stopped=state.stopRequested
  entry.report=result.report || null;entry.error=result.reportError || result.interruption || ''
  entry.iteration=createRoundIteration({entry,runner:runnerApi,onBusy:value=>{state.pageBusy=value;syncRun()}})
}

async function reviewRound(entry) {
  if(!autoQa.checked || state.stopRequested || entry.result?.cancelled || !entry.report?.reportId)return
  if(entry.result?.interruption && !entry.result?.tests?.length)return
  iterationHost.replaceChildren(entry.iteration.root);iterationHost.hidden=false
  setStatus('AI 迭代中','running');setBanner(`第 ${entry.round} 轮已结束，${entry.engine==='cypress'?'正在复盘报告并生成候选用例':'正在生成探索记录、测试点与新用例'}…`,'ok')
  await entry.iteration.explore({duringRoundReview:true})
}

function firstFailedRound() {
  return history.find(entry => entry.result?.tests?.some(test => test.status === 'failed'))
}

function linkFailure(node, entry, spec) {
  entry.iteration?.linkFailure(node, spec, error => {
    if (state.running || state.pageBusy) return false
    if (selectedRound !== entry.round) selectRound(entry.round)
    if (node !== banner) setBanner(`第 ${entry.round} 轮：运行失败：${error}`, 'bad', entry, spec)
    return true
  })
}

function setBanner(message, kind, entry, spec) {
  banner.textContent = message || ''
  banner.removeAttribute('title')
  banner.className = kind === 'ok' ? 'banner ok' : 'banner'
  const target = spec || entry?.result?.tests?.find(test => test.status === 'failed')?.spec
  if (target) linkFailure(banner, entry, target)
}

function setError(message) {
  setBanner(message, 'bad')
}

function setStatus(text, kind) {
  status.textContent = text
  statusCard.className = kind ? `metric ${kind}` : 'metric'
}

function syncRun() {
  cypressInstall.disabled=state.running || state.pageBusy
  onState({ ...state })
  projectInput.readOnly = desktop || state.running || state.pageBusy
  openBtn.disabled = state.running || state.pageBusy
  exampleBtn.disabled = state.running || state.pageBusy
  certificate.setBusy(state.running || state.pageBusy)
  pauseBtn.disabled = official() || !state.running || state.pageBusy || state.stopRequested || (state.pauseRequested && !state.paused)
  roundsInput.disabled = state.running || state.pageBusy
  autoQa.disabled=state.running || state.pageBusy
  resetBtn.disabled = state.running || state.pageBusy
  documentsBtn.disabled=!state.project||state.running||state.pageBusy
  browserSelect.disabled = state.running || state.pageBusy
  engineSelect.disabled = state.running || state.pageBusy
  modeSelect.disabled = state.running || state.pageBusy
  baseInput.disabled = state.running || state.pageBusy
  stopBtn.disabled = !state.running || state.stopRequested
  pauseBtn.textContent = state.paused ? '继续运行' : '暂停'
  const boxes = [...specs.querySelectorAll('input')]
  const selected = boxes.filter((input) => input.checked).length
  specCount.textContent = boxes.length ? `${selected}/${boxes.length}` : '0'
  allBtn.textContent = boxes.length && selected === boxes.length ? '取消' : '全选'
  allBtn.disabled=state.running||state.pageBusy||selectedRound!=null
  for(const input of boxes)input.disabled=state.running||state.pageBusy||selectedRound!=null
  if (!state.running) runBtn.disabled = state.pageBusy || selectedRound!=null || selected === 0 || browserSelect.options.length === 0
  for (const button of log.querySelectorAll('.run')) button.disabled = official() || state.running || state.pageBusy || !button.parentElement.dataset.test
  for (const button of root.querySelectorAll('.source-jump')) button.disabled = state.running || state.pageBusy
  for(const tab of [...sourceTabs.querySelectorAll('button'),...resultTabs.querySelectorAll('button')])tab.disabled=state.running||state.pageBusy||tab.dataset.unavailable==='true'
  for(const entry of history)entry.iteration?.sync()
}

function selectedSpecs() {
  return [...specs.querySelectorAll('input:checked')].map((input) => input.value)
}

function renderProject(info) {
  cypressInstall.hidden=true
  const changed = state.project?.root !== info.root
  if (changed && nodeTasks()) {
    engineSelect.value = 'rust'
    engineNotice.hidden = true
  }
  if (changed) resetLog()
  if (!baseInput.value || changed) baseInput.value = info.baseUrl || ''
  state.project = info
  projectInput.value = info.root
  projectInput.title = info.root
  currentSelection=new Set(info.specs)
  renderSpecs();renderTabs()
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
  history.length=0;selectedRound=null;aggregateReport=null;aggregateError='';aggregateOutcome=null;manualResult=null
  iterationHost.replaceChildren();iterationHost.hidden=true
  sourceHint.hidden=true
  renderTabs()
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
    const diskOnly = history.find(entry => entry.round === event.round)?.engine === 'cypress' || event.test === '运行中断'
    const targetable = event.test && !diskOnly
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
      if (kind === 'case' && targetable) node.querySelector('.case-target').click()
      else toggleFold(node, fold)
    })
    const run = el('button', targetable ? 'run' : 'run idle', '运行')
    run.type = 'button'
    run.disabled = state.running || !event.test
    run.setAttribute('aria-label', kind === 'case' ? `运行用例 ${event.test}` : `运行到步骤 ${event.command}`)
    run.title='手动运行当前用例，不记录轮次或探索'
    run.addEventListener('click', (ev) => {
      ev.stopPropagation()
      runTarget(event.spec, event.test, Number(node.dataset.index || 0), node.closest('.group')).catch(error => setError(String(error)))
    })
    const line = el(kind === 'case' && targetable ? 'button' : 'span', 'line')
    node.append(el('span', 'rail'), run, fold, el('span', 'tag'), line)
    if (kind === 'case' && targetable) {
      const adjust = el('button', 'ai-adjust', 'AI 调整')
      const select = (open = false) => {
        const steps = [...(node.parentElement.querySelectorAll('.cmd:not([data-retry])') || [])].map(row => ({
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
      // Retry rows are evidence, not additional steps in the source script.
      if (event.attempt > 1) {
        node.dataset.retry = String(event.attempt)
        run.replaceWith(el('span', 'retry-placeholder'))
      } else node.dataset.index = String(steps.querySelectorAll('.cmd').length)
    }
  }
  paint(node, event, kind)
  if (kind === 'case') setGroupOpen(node.parentElement, event.status === 'running')
  if (!state.pinning) log.parentElement.scrollTop = log.parentElement.scrollHeight
}

async function runTarget(spec, test, command = 0, selectedGroup) {
  if (!state.project || state.running || state.pageBusy || official()) return
  if (!spec || !test) return
  if (nodeTasks() && specOverrides.get(spec)) return setError('Rust + Node 只运行磁盘版本，请先保存或取消会话覆盖。')
  if(selectedRound!=null)selectRound(null)
  let group = selectedGroup?.dataset.round==='0' ? selectedGroup : groups.get(`${spec}\n${test}`)
  if(!group || group.dataset.round!=='0') {
    rowFor({id:`manual-${runRequestId()}`,round:0,phase:'test',status:'info',spec,test,command:'',detail:''},'case')
    group=groups.get(`${spec}\n${test}`)
  }
  for (const item of group.querySelectorAll('.picked, .later, .running')) {
    item.classList.remove('picked', 'later', 'running')
  }
  const mainRows = [...(group?.querySelectorAll('.cmd') || [])]
  const node = command > 0 ? mainRows[command - 1] : group?.querySelector('.case')
  node?.classList.add('picked')
  setGroupOpen(group, true)
  reportView.clear()
  iterationHost.replaceChildren();iterationHost.hidden=true
  manualResult=null
  passedCount.textContent='0';failedCount.textContent='0'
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
        engine: engineSelect.value,
        manual: true,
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
    renderTargetSummary(log, summary, { spec, test, row: group?.querySelector('.case') }, paint)
    passedCount.textContent = String(summary.passed)
    failedCount.textContent = String(summary.failed)
    const outcome = summary.interruption ? {label:'已中断',message:summary.interruption,kind:'bad'} : describeRun(summary, command)
    manualResult={passed:summary.passed,failed:summary.failed,report:summary.report || null,error:summary.reportError || '',outcome}
    setBanner(outcome.message, outcome.kind)
    setStatus(outcome.label, outcome.kind === 'ok' ? 'good' : outcome.kind)
    return summary
  } catch (error) {
    manualResult={passed:0,failed:0,report:null,error:'',outcome:{label:'已中断',message:String(error),kind:'bad'}}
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
    let row = rows[state.pinCursor]
    if(!row && group) {
      rowFor({...event,id:`manual-${state.activeRunId}-${state.pinCursor}`,round:0},'cmd')
      row=group.querySelectorAll('.cmd')[state.pinCursor]
    }
    state.pinCursor += 1
    if (row) paint(row, event, 'cmd')
    return
  }
  const row = rows[Math.max(state.pinCursor - 1, 0)]
  if (row) paint(row, event, 'cmd')
}

async function loadInfo() {
  const info = await call('app_info')
  installedBrowsers = info.browsers
  renderBrowsers()
  syncRun()
}

function renderBrowsers() {
  const previous = browserSelect.value
  browserSelect.replaceChildren()
  const choices = official() ? [{label:'Cypress Electron',path:'electron'}, ...installedBrowsers.filter(browser => browser.path !== 'webview://tauri')] : installedBrowsers
  for (const browser of choices) {
    const option = el('option', null, browser.label || browser.name)
    option.value = browser.path
    browserSelect.append(option)
  }
  if (choices.some(browser => browser.path === previous)) browserSelect.value = previous
  if (!choices.length) setError('没有找到可用浏览器')
}

engineSelect.addEventListener('change', () => {
  cypressInstall.hidden=true
  engineNotice.hidden = !official() && !nodeTasks()
  engineNotice.textContent = nodeTasks()
    ? '仅用于可信项目。执行 cy.task 时会加载项目配置并运行 Node 插件。仅支持磁盘规格。'
    : '请运行可信项目。官方 Cypress 会加载磁盘上的规格、配置和插件，并按配置生成产物。轮后 AI 只能复盘报告；不支持单步或会话覆盖。'
  certificate.root.hidden = official()
  verifyBtn.hidden = official()
  if (official()) modeSelect.value = 'headless'
  renderBrowsers(); syncRun(); setError('')
})

allBtn.addEventListener('click', () => {
  const boxes = [...specs.querySelectorAll('input')]
  const check = boxes.some((input) => !input.checked)
  for (const input of boxes) input.checked = check
  currentSelection=new Set(check?boxes.map(input=>input.value):[])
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
  if (!state.project || state.running || state.pageBusy || selectedRound!=null) return
  let rounds
  try { rounds = readRounds(roundsInput.value) } catch (error) { setError(String(error)); return }
  const startRound=(history[history.length-1]?.round || 0)+1
  if(startRound+rounds-1>100)return setError('当前会话最多保留 100 轮，请重置后开始新的轮次。')
  const selected = selectedSpecs()
  const overrides = specOverrides.selected(selected)
  if (official() && Object.keys(overrides).length) return setError('官方 Cypress 只运行磁盘版本。请先保存或取消所选规格的会话覆盖。')
  if (nodeTasks() && Object.keys(overrides).length) return setError('Rust + Node 只运行磁盘版本，请先保存或取消会话覆盖。')
  if (official()) {
    state.pageBusy=true;syncRun()
    try {
      const readiness=await call('ai_cypress_status',{request:{project:state.project.root}})
      if(!readiness?.ready) {
        cypressInstall.hidden=false
        setError(readiness?.message || 'Cypress 未安装，请点击「安装 Cypress」，使用软件自带 Node 安装。')
        return
      }
      cypressInstall.hidden=true
    } catch(error) {setError(String(error));return}
    finally {state.pageBusy=false;syncRun()}
  }
  const engine = engineSelect.value
  const baseUrl = baseInput.value.trim()
  const request = { project: state.project.root, specs: selected, overrides, engine,
    ignoreCertificateErrors: !official() && certificate.input.checked, browser: browserSelect.value,
    headless: modeSelect.value === 'headless', baseUrl: official() && baseUrl === state.project.baseUrl ? null : baseUrl || null, keepOpen: !official() && (autoQa.checked || modeSelect.value !== 'headless') }
  manualResult=null
  state.running = true
  state.paused = false
  state.stopRequested = false
  state.pauseRequested = false
  if(!history.length)resetLog()
  for(const node of log.children)node.hidden=false
  setError('')
  setStatus('运行中', 'running')
  syncRun()
  try {
    const result = await runRounds({ rounds,startRound,request, shouldStop: () => state.stopRequested,
      run: request => call('run_specs', { request }),
      async onStart({ round, count, runId }) {
        while (state.pauseRequested && !state.stopRequested) await new Promise(resolve => setTimeout(resolve, 20))
        if (state.stopRequested) return
        state.round = round; state.activeRunId = runId
        setStatus('运行中','running')
        history.push({round,runId,engine,project:state.project.root,specs:[...selected],overrides:{...request.overrides},result:null,report:null,error:''})
        renderTabs()
        if (count > 1 || round>1) {empty.remove();const heading=el('h3','round-heading',`第 ${round} / ${startRound+count-1} 轮`);heading.dataset.round=round;log.append(heading)}
        setBanner(count > 1 ? `正在运行第 ${round} / ${count} 轮` : '', 'ok')
      },
      async onComplete({ round, result, summary }) {
        const entry=history.find(item=>item.round===round)
        finishRound(entry,result)
        passedCount.textContent = String(summary.passed); failedCount.textContent = String(summary.failed)
        renderSummary(log, result, rowFor, round)
        for (const row of log.querySelectorAll(`.case.failed[data-round="${round}"]`)) {
          if (entry.engine !== 'cypress' && row.dataset.test !== '运行中断') continue
          linkFailure(row.querySelector('.line'), entry, row.dataset.spec)
        }
        state.activeRunId = ''
        await reviewRound(entry)
      },
    })
    if (!result.interrupted) { passedCount.textContent = String(result.summary.passed); failedCount.textContent = String(result.summary.failed) }
    const unfinished=history.find(item=>item.round===state.round&&!item.result)
    if(unfinished)finishRound(unfinished,{passed:0,failed:0,tests:[],cancelled:result.summary.cancelled,interruption:result.interruption || '此轮未取得完整结果'})
    if(result.summary.cancelled&&history.length)history[history.length-1].stopped=true
    const reporting=await batchReport(state.project.root,{...result,count:startRound+rounds-1,
      reportIds:history.flatMap(item=>item.report?.reportId?[item.report.reportId]:[]),
      reportErrors:history.flatMap(item=>item.error?[`第 ${item.round} 轮：${item.error}`]:[])})
    aggregateReport=reporting.report;aggregateError=reporting.error
    showRunReport(reportView,reporting.report,reporting.error)
    const combined=historySummary()
    passedCount.textContent=String(combined.passed);failedCount.textContent=String(combined.failed)
    const outcome = result.interruption ? {label:'已中断',message:result.interruption,kind:'bad'} : result.summary.cancelled ? describeRun({...combined,cancelled:true}) : historyOutcome()
    aggregateOutcome=outcome
    const progress = rounds > 1 ? `已完成 ${result.completed} / ${rounds} 轮。` : ''
    setBanner(progress + outcome.message, outcome.kind, firstFailedRound())
    setStatus(outcome.label, outcome.kind === 'ok' ? 'good' : outcome.kind)
  } catch (error) { setError(String(error)); setStatus('已中断', 'bad') }
  finally {
    state.running = false; state.paused = false; state.pauseRequested = false; state.activeRunId = '';renderTabs();syncRun()
  }
})

stopBtn.addEventListener('click', () => {
  state.stopRequested = true
  history[history.length-1]?.iteration?.cancel()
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
  renderSpecs()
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
  if (official()) throw new Error('官方 Cypress 请从运行栏重跑整份规格。')
  if (state.running || state.pageBusy) throw new Error('请先结束当前运行或页面跳转，再重跑此用例。')
  const row = [...log.querySelectorAll('.case')].find((node) => node.dataset.spec === spec && node.dataset.test === test)
  if (!row) throw new Error('该用例尚无运行记录，请先运行对应规格。')
  return runTarget(spec, test, 0)
}

runnerApi={
  getContext: () => ({ ...state, project: state.project?.root || '', specs: state.project?.specs || [], baseUrl: baseInput.value.trim() || state.project?.baseUrl || '', browser: browserSelect.value }),
  getOverride: specOverrides.get,
  setOverride: (spec,value)=>{specOverrides.set(spec,value);renderSpecs();setBanner('用例调整已叠加，切换“当前”运行下一轮。','ok')},
  restoreOverride: spec=>{const restored=specOverrides.restore(spec);renderSpecs();return restored},
  pause, resume, rerun, notice: setBanner,
  setPageBusy: value => { state.pageBusy = value; syncRun() },
  openProject: async path => {
    if (state.running || state.pageBusy) throw new Error('请先结束当前运行或页面跳转，再打开生成的项目。')
    await choose(path)
  },
  refreshProject: async () => {
    if (!state.project) return
    const selected = selectedRound==null?new Set(selectedSpecs()):new Set(currentSelection)
    const previous = new Set(state.project.specs)
    const info=await call('open_project',{path:state.project.root})
    if(info.root!==state.project.root)throw new Error('刷新项目返回了不同的项目路径')
    state.project=info
    currentSelection=new Set(state.project.specs.filter(spec=>!previous.has(spec)||selected.has(spec)))
    renderSpecs();onProject(info)
    syncRun()
  },
  getCases: () => selectedRound==null ? casesFromGroups(groups) : casesFromGroups(new Map([...log.querySelectorAll('.group')]
    .filter(group=>Number(group.dataset.round)===selectedRound)
    .map(group=>{const row=group.querySelector('.case');return [`${row?.dataset.spec || ''}\n${row?.dataset.test || ''}`,group]}))),
}
return runnerApi

}
