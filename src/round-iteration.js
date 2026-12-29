import { call, subscribe } from './api.js'
import { el, button, field, notice } from './ui.js'
import { createProposal } from './proposal.js'
import { runRequestId } from './runner-rounds.js'
import { createArtifactsView } from './artifacts-view.js'
import { renderSource, revealLine, linkSourceLines } from './source-editor.js'

export function capturedSources(report) {
  const file=report?.files?.find(item=>/(?:^|[/\\])evidence\.json$/.test(item.path))
  if(!file)return []
  try {return JSON.parse(file.content).evidence?.specs?.filter(item=>typeof item.path==='string'&&typeof item.content==='string') || []}
  catch {return []}
}

// Rust errors already carry original source lines. For Cypress, use only a
// frame from this spec: application and runner internals have separate lines.
function specFailure(test, official) {
  if (test.status !== 'failed' || !test.error) return null
  if (!official) return test.error
  const [message, ...stack] = test.error.split(/\n\s*at\s+/)
  for (const frame of stack) {
    const location = frame.replaceAll('\\', '/').trim().match(/:(\d+):\d+\)?$/)
    if (!location) continue
    const path = location.input.slice(0, location.index)
    if (path === test.spec || path.endsWith('/' + test.spec) || path.endsWith('(' + test.spec)) {
      return `${test.spec}: 第 ${location[1]} 行：${message.trim()}`
    }
  }
  return null
}

export function createRoundIteration({ entry, runner, onBusy }) {
  const reportOnly=entry.engine==='cypress'
  const root=el('details','round-iteration')
  root.append(el('summary',null,`第 ${entry.round} 轮用例版本与迭代`))
  const body=el('div','round-iteration-body')
  const qaSection=el('section','round-qa')
  const qaHeading=el('h3',null,'AI 探索记录与新用例')
  const qaRecords=el('div','qa-records'),qaPoints=el('div','qa-test-points'),newCases=el('div','qa-new-cases')
  const qaStatus=notice(),qaArtifacts=createArtifactsView('QA 探索证据与分析文件')
  qaSection.append(qaHeading,qaStatus.node,qaRecords,qaPoints,newCases,qaArtifacts.root)
  body.append(qaSection)
  const sourceViews=el('details','round-source-versions')
  sourceViews.append(el('summary',null,'查看本轮原始用例源码'))
  const sources=capturedSources(entry.report)
  const locations = new Map()
  const failures = new Map()
  for (const test of entry.result?.tests || []) {
    const detail = specFailure(test, reportOnly)
    if (!detail) continue
    if (!failures.has(test.spec)) failures.set(test.spec, new Map())
    failures.get(test.spec).set(test.error, detail)
  }
  const scope=el('div','round-iteration-scope')
  for(const source of sources) {
    const label=el('label','check-label'),input=el('input')
    input.type='checkbox';input.value=source.path
    input.checked=entry.result?.tests?.some(test=>test.spec===source.path&&test.status==='failed') || sources.length===1
    label.append(input,el('span',null,source.path));scope.append(label)
    const view=el('details','source-review round-source')
    view.dataset.spec=source.path
    const errors = failures.get(source.path)
    const code = el('pre','source-code',source.content)
    // A session can retain 100 rounds. Create individual rows only for opened files.
    function numberLines() {
      if (!code.childElementCount) renderSource(code, source.content, errors ? [...errors.values()].join('\n') : '')
    }
    view.addEventListener('toggle', () => { if (view.open) numberLines() })
    view.append(el('summary',null,source.path),code);sourceViews.append(view)
    locations.set(source.path, {view, code, numberLines, errors, count: errors ? source.content.split('\n').length : 0})
  }
  function showSource(spec, line) {
    const file = locations.get(spec)
    if (!file) return
    root.open = true; sourceViews.open = true; file.view.open = true
    file.numberLines()
    if (line || file.code.querySelector('.source-error')) revealLine(file.code, line)
    else file.view.querySelector('summary').scrollIntoView({block:'nearest'})
  }
  function linkFailure(node, spec, select) {
    const file = locations.get(spec)
    if (!file?.errors) return
    const text = node.textContent
    const match = [...file.errors].find(([error]) => text.endsWith(error))
    if (!match) return
    if (reportOnly) {
      node.title = text
      node.textContent = text.slice(0, -match[0].length) + match[1]
    }
    linkSourceLines(node, spec, file.count, line => {
      if (select(match[0])) showSource(spec, line)
    })
  }
  const notes=field('探索记录（补充）',{tag:'textarea',rows:3,placeholder:'填写实际观察、操作或请求、初始数据、假设及证据位置。未观察的内容保持待核验。'})
  notes.input.setAttribute('aria-label','本轮探索记录')
  const instruction=field('迭代要求（可选）',{tag:'textarea',rows:2,placeholder:'说明需要补充或修订的测试点，保留原业务预期。'})
  instruction.input.setAttribute('aria-label','本轮迭代要求')
  const feedback=notice(),proposals=el('div','round-proposals')
  const reviews=[]
  const newReviews=[]
  const generationFailures=new Map(),failureEvidence=new Map()
  let busy=false,cancelled=false,activeId=''
  let analysis=null
  const subscriptions=()=>subscribe('ai-event',event=>{
    if(event.id!==activeId)return
    if(event.type==='qa_partial'){showAnalysis(event.analysis);return}
    if(event.type==='qa_generation_failed'){failureEvidence.set(event.spec,event);return}
    if(cancelled)return
    if(event.type==='qa_observe') {
      qaStatus.set(`正在只读观察：${event.probe.kind}${event.probe.selector?' '+event.probe.selector:''}`)
      void call('ai_qa_observe',{request:{id:activeId,observationId:event.observationId,probe:event.probe}}).catch(error=>qaStatus.set(String(error),'bad'))
    } else if(event.type==='model')qaStatus.set(`正在使用 ${event.model} 生成探索记录与新用例…`)
    else if(['finalizing','repairing'].includes(event.type))qaStatus.set(event.text)
  })

  function showAnalysis(value) {
    analysis=value
    qaRecords.replaceChildren();qaPoints.replaceChildren()
    qaRecords.append(el('p','muted',`${value.summary}\n${value.status} · 准确重放：待核验`))
    for(const record of value.records || []) {
      const detail=el('details','qa-record')
      const command=record.observationCommand
      detail.append(el('summary',null,`${record.id} · ${record.status}${command?` · ${command.kind}${command.selector?' '+command.selector:''}`:''}`))
      detail.append(el('pre','source-code',record.observed!=null?JSON.stringify(record.observed,null,2):record.error || '未取得实时页面观察'),
        el('p','muted',`假设：${record.hypothesis || '待分析'}\n下一步：${record.nextCommand || '待评审'}\n证据：${record.evidenceRef}`))
      qaRecords.append(detail)
    }
    for(const point of value.testPoints || []) {
      const row=el('div','qa-test-point')
      row.append(el('p',null,`${point.id} · ${point.title}`),el('p','muted',`预期：${point.expected}\n待评审 · 未执行 · 来源：${point.evidenceIds.join(', ')}`))
      qaPoints.append(row)
    }
    if(!value.testPoints?.length)qaPoints.append(el('p','muted','当前证据尚未形成可靠的新测试点；补充页面观察或探索记录后可重新分析。'))
    qaArtifacts.show(value.files || [],value.directory || '')
  }

  async function generateNewCases(value) {
    for(const point of value.testPoints) {
      if(cancelled)break
      const category=sources[0]?.path.split('/')[2]
      const directory=/^[a-z][a-z0-9-]{0,63}$/.test(category || '')?category:'exploration'
      const spec=`cypress/e2e/${directory}/qa-r${entry.round}-${value.analysisId.slice(0,8)}-${point.id.toLowerCase()}.cy.js`
      const card=el('section','qa-new-case')
      newCases.append(card)
      await generatePoint(value,point,spec,card)
    }
  }

  async function generatePoint(value,point,spec,card) {
    activeId=runRequestId()
    card.replaceChildren(el('h3',null,`新用例 · ${point.title}`))
    qaStatus.set(`正在生成新用例：${point.title}`)
    try {
      const proposalValue=await call('ai_qa_generate',{request:{id:activeId,project:entry.project,analysisId:value.analysisId,testPointId:point.id,spec}})
      if(cancelled)return
      if(runner.getContext().project!==entry.project)throw new Error('项目已改变，请重新生成。')
      const proposal=createProposal({runner,mode:'generate',refresh:runner.refreshProject,
        onBusy:value=>{onBusy(value);sync()}})
      proposal.show(proposalValue,{project:entry.project});proposal.sync(true);newReviews.push(proposal)
      generationFailures.delete(spec)
      card.append(proposal.root)
    } catch(error) {
      if(cancelled)return
      generationFailures.set(spec,String(error))
      card.append(el('p','form-notice bad qa-new-case-error',`此用例未生成：${error}`))
      const evidence=failureEvidence.get(spec)
      if(evidence) {
        const artifacts=createArtifactsView('查看未通过校验的草案与错误')
        artifacts.show(evidence.files,evidence.directory);card.append(artifacts.root)
      }
      const retry=button('重试此用例',async()=>{
        if(busy || runner.getContext().running || runner.getContext().pageBusy)return
        busy=true;cancelled=false;onBusy(true);sync();retry.disabled=true
        const unsubscribe=subscriptions()
        try {await generatePoint(value,point,spec,card);if(!cancelled)showCompletion(value)}
        finally {unsubscribe();busy=false;activeId='';onBusy(false);sync();retry.disabled=false}
      })
      card.append(retry)
    }
  }

  function showCompletion(value) {
    const count=generationFailures.size
    qaStatus.set(`${count?'部分完成：':'已完成：'}${value.records.length} 条探索记录、${value.testPoints.length} 个测试点、${newReviews.length} 份新用例和 ${reviews.length} 份迭代草案。${count?`${count} 项未生成，详见对应错误，可单独重试。`:'审阅后保存或叠加，再运行调整版本。'}`,count?'bad':'ok')
  }

  async function reviseFailedCases(value) {
    const failed=[...new Set((entry.result?.tests || []).filter(test=>test.status==='failed'&&sources.some(source=>source.path===test.spec)).map(test=>test.spec))].slice(0,10)
    for(const spec of failed) {
      if(cancelled)break
      activeId=runRequestId();qaStatus.set(`正在结合本轮探索迭代原用例：${spec}`)
      const test=entry.result.tests.find(test=>test.spec===spec && test.status==='failed')?.name || ''
      try {
        const result=await call('ai_adjust',{request:{id:activeId,project:entry.project,spec,test,skillPath:null,
          reportId:entry.report.reportId,analysisId:value.analysisId,explorationNotes:notes.input.value,
          instruction:instruction.input.value.trim() || '结合 setup-test-qa 实际探索记录评审此轮失败并迭代用例；保留原业务预期，真实产品失败和缺失证据保留待确认。',
          sourceOverride:runner.getOverride(spec)?.updated || null}})
        if(cancelled)break
        const proposal=createProposal({runner,mode:'adjust',rerun:runner.rerun,
          onOverlay:value=>runner.setOverride(value.specPath,value),hasOverlay:spec=>Boolean(runner.getOverride(spec)),onBusy})
        proposal.show(result,{project:entry.project,target:test?{spec,test}:null});proposal.sync(true);reviews.push(proposal);proposals.append(proposal.root)
      } catch(error) {
        if(cancelled)break
        generationFailures.set(`revision:${spec}`,String(error))
        proposals.append(el('p','form-notice bad qa-revision-error',`原用例修订未生成：${spec}；${error}`))
      }
    }
  }

  async function explore({duringRoundReview=false}={}) {
    if(busy || runner.getContext().running&&!duringRoundReview || runner.getContext().pageBusy || !entry.report?.reportId || !sources.length)return
    const selected=[...scope.querySelectorAll('input:checked')].map(input=>input.value)
    const specs=(selected.length?selected:sources.map(item=>item.path)).slice(0,10)
    root.open=true;busy=true;cancelled=false;onBusy(true);sync();newCases.replaceChildren();newReviews.length=0;proposals.replaceChildren();reviews.length=0;generationFailures.clear();failureEvidence.clear()
    const unsubscribe=subscriptions()
    try {
      activeId=runRequestId();qaStatus.set(reportOnly?'setup-test-qa 正在复盘官方 Cypress 报告…':'setup-test-qa 正在分析本轮报告并选择只读观察点…')
      const value=await call('ai_qa_explore',{request:{id:activeId,project:entry.project,reportId:entry.report.reportId,specs,
        notes:[notes.input.value,instruction.input.value].filter(Boolean).join('\n')}})
      if(cancelled)return
      if(!value?.analysisId)throw new Error('未取得 QA 探索分析，请更新并重启桌面服务后重试。')
      showAnalysis(value)
      await generateNewCases(value)
      if(!reportOnly)await reviseFailedCases(value)
      if(!cancelled)showCompletion(value)
    } catch(error){qaStatus.set(cancelled?'AI 探索已取消；已取得的证据保留。':String(error),'bad')}
    finally {unsubscribe();busy=false;activeId='';onBusy(false);sync()}
  }
  const exploreButton=button(reportOnly?'AI 复盘报告并生成新用例':'AI 探索并生成新用例',()=>explore(),'primary')
  const exploreActions=el('div','actions');exploreActions.append(exploreButton);qaSection.insertBefore(exploreActions,qaStatus.node)
  const generate=button('根据本轮报告迭代',async()=>{
    if(busy || runner.getContext().running || runner.getContext().pageBusy)return
    const selected=[...scope.querySelectorAll('input:checked')].map(input=>input.value)
    if(!selected.length)return feedback.set('请选择需要迭代的用例脚本。','bad')
    if(selected.length>20)return feedback.set('每次最多迭代 20 个用例脚本。','bad')
    busy=true;cancelled=false;onBusy(true);sync();proposals.replaceChildren();reviews.length=0
    const unsubscribe=subscribe('ai-event',event=>{
      if(event.id!==activeId || cancelled)return
      if(event.type==='model')feedback.set(`正在使用 ${event.model} 根据第 ${entry.round} 轮报告迭代…`)
      else if(['finalizing','repairing'].includes(event.type))feedback.set(event.text)
    })
    try {
      for(const spec of selected) {
        if(cancelled)break
        feedback.set(`正在根据第 ${entry.round} 轮报告生成：${spec}`)
        activeId=runRequestId()
        const test=entry.result?.tests?.find(item=>item.spec===spec)?.name || ''
        const value=await call('ai_adjust',{request:{id:activeId,project:entry.project,spec,test,skillPath:null,
          reportId:entry.report.reportId,explorationNotes:notes.input.value,
          instruction:instruction.input.value.trim() || '根据本轮失败、原始证据和探索记录完善用例；保留原业务预期，证据不足列待确认。',
          sourceOverride:runner.getOverride(spec)?.updated || null}})
        if(cancelled)break
        if(runner.getContext().project!==entry.project)throw new Error('项目已改变，请重新生成。')
        const proposal=createProposal({runner,mode:'adjust',rerun:runner.rerun,
          onOverlay:value=>runner.setOverride(value.specPath,value),hasOverlay:spec=>Boolean(runner.getOverride(spec)),
          onBusy:value=>onBusy(value)})
        proposal.show(value,{project:entry.project,target:test?{spec,test}:null})
        proposal.sync(true);reviews.push(proposal)
        proposals.append(proposal.root)
      }
      feedback.set(cancelled?'迭代已取消；已生成的草案保留。':'草案已生成。审阅并叠加调整后，切换“当前”运行下一轮。','ok')
    } catch(error) {feedback.set(cancelled?'迭代已取消。':String(error),'bad')}
    finally {unsubscribe();busy=false;activeId='';onBusy(false);sync()}
  },'primary')
  const cancel=button('取消迭代',async()=>{
    cancelled=true;sync()
    if(activeId)try {await call('ai_cancel',{id:activeId})} catch(error){feedback.set(String(error),'bad')}
  })
  function cancelCurrent(){if(busy&&!cancelled)cancel.click()}
  function sync() {
    generate.disabled=busy || !entry.report?.reportId || !sources.length || runner.getContext().running
    exploreButton.disabled=busy || !entry.report?.reportId || !sources.length || runner.getContext().running
    cancel.disabled=!busy || cancelled
    for(const input of [notes.input,instruction.input,...scope.querySelectorAll('input')])input.disabled=busy
    for(const proposal of reviews)proposal.sync(busy || runner.getContext().running)
    for(const proposal of newReviews)proposal.sync(busy || runner.getContext().running)
  }
  body.append(el('p','muted',reportOnly?'本轮仅复盘报告。AI 以 Rust 运行器 API 生成独立候选用例，保留原 Cypress 规格及其断言。':'本轮源码与报告保留为历史版本。探索记录作为补充证据；草案审阅后叠加到当前用例，再运行下一轮。'),scope,notes.wrapper,instruction.wrapper)
  if(!sources.length)body.append(el('p','muted','此轮未取得源码快照，可查看报告；重新运行并取得完整证据后可迭代。'))
  const actions=el('div','actions');if(!reportOnly)actions.append(generate)
  exploreActions.append(cancel)
  body.append(actions,feedback.node,proposals,sourceViews);root.append(body);sync()
  return {root,sync,explore,cancel:cancelCurrent,showSource,linkFailure}
}
