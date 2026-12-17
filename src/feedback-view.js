import { call, subscribe } from './api.js'
import { el, button, field, notice } from './ui.js'
import { diffLines } from './proposal-diff.js'

const states={pending:'待处理',resolved:'已解决',queued:'已排队',running:'AI 正在分析',proposed:'待审阅',failed:'失败',cancelled:'已取消',
  applying:'正在应用',applied:'已应用', 'rolling-back':'正在回滚','rolled-back':'已回滚','recovery-required':'需要恢复检查'}
const activeStates=new Set(['queued','running','applying','rolling-back'])
const time=value=>{const date=new Date(value);return Number.isFinite(date.getTime())?date.toLocaleString('zh-CN'):''}

export function createFeedbackView({runner,getSource=()=>''}) {
  const root=el('section','workspace-view feedback-view');root.hidden=true
  const heading=el('header','view-heading')
  heading.append(el('h1',null,'用户反馈'),el('p','muted','反馈保存在本机。每天本地时间 20:00 或手动触发 AI 前端修复；只生成待审阅方案，不自动修改源码。应用关闭或休眠时无法准点执行，启动后检查当天待处理反馈。'))
  const form=el('form','card feedback-form')
  const title=field('反馈标题（可选）');title.input.maxLength=200
  const text=field('问题、复现步骤与期望结果',{tag:'textarea',rows:5,placeholder:'说明在哪个页面做了什么操作、实际结果和期望结果。请勿填写密码、API Key 或其他凭据。'})
  text.input.maxLength=8000;text.input.setAttribute('aria-label','用户反馈内容')
  const submit=button('提交反馈',null,'primary');submit.type='submit'
  const feedback=notice();form.append(title.wrapper,text.wrapper,submit,feedback.node)
  const toolbar=el('div','actions card')
  const enabled=el('input');enabled.type='checkbox';enabled.setAttribute('aria-label','每天20点处理反馈')
  const scheduleLabel=el('label','check-label');scheduleLabel.append(enabled,el('span',null,'每天 20:00 自动处理'))
  const run=button('立即使用 AI 处理',()=>perform(async()=>{
    const feedbackIds=[...entries.querySelectorAll('input:checked')].map(input=>input.value)
    const result=await call('ai_feedback_run',feedbackIds.length?{feedbackIds}:{})
    feedback.set(result.state==='skipped'?`暂未启动：${result.reason==='busy'?'当前测试或 AI 操作仍在进行':'没有待处理反馈或已有待审阅方案'}`:'反馈修复已排队，可在下方查看进度。',result.state==='skipped'?'':'ok')
  }),'primary')
  const cancel=button('取消反馈修复',()=>perform(async()=>{await call('ai_feedback_cancel',{});feedback.set('已请求取消，反馈会保留。')}))
  const refresh=button('刷新反馈',()=>load())
  const schedule=el('p','muted')
  toolbar.append(scheduleLabel,run,cancel,refresh)
  const pending=el('section','card');pending.append(el('h3',null,'反馈记录（勾选后可手动重新处理）'))
  const entries=el('div','feedback-entries');pending.append(entries)
  const proposals=el('section','card');proposals.append(el('h3',null,'AI 前端修复方案'))
  const repairs=el('div','feedback-repairs');proposals.append(repairs)
  root.append(heading,form,toolbar,schedule,pending,proposals)
  let busy=false,loading=false
  let data={feedback:[],repairs:[],schedule:{enabled:true,hour:20,minute:0,lastRunDay:null}}

  function sync() {
    const context=runner.getContext()
    const host=context.running || context.pageBusy
    const running=data.repairs.some(item=>activeStates.has(item.state))
    submit.disabled=busy
    title.input.disabled=busy;text.input.disabled=busy
    enabled.disabled=busy || loading
    run.disabled=busy || host || running || !data.feedback.some(item=>item.state==='pending')
    cancel.disabled=busy || !running
    refresh.disabled=loading
    for(const node of repairs.querySelectorAll('button'))node.disabled=busy || host || running || data.sourceReadOnly
  }
  function render() {
    const selected=new Set([...entries.querySelectorAll('input:checked')].map(input=>input.value))
    entries.replaceChildren()
    for(const item of [...data.feedback].reverse()) {
      const row=el('article','feedback-entry')
      const label=el('label','check-label')
      const check=el('input');check.type='checkbox';check.value=item.id;check.disabled=item.state!=='pending';check.checked=selected.has(item.id)
      label.append(check,el('strong',null,`${item.title || item.id} · ${states[item.state] || item.state}`))
      row.append(label,el('p','muted',`${time(item.createdAt)} · ${item.source || ''}`),el('p','feedback-text',item.text))
      entries.append(row)
    }
    if(!data.feedback.length)entries.append(el('p','muted','暂无反馈。'))
    repairs.replaceChildren()
    for(const item of [...data.repairs].reverse()) {
      const row=el('details','feedback-repair');row.open=activeStates.has(item.state) || item.state==='proposed'
      row.append(el('summary',null,`${item.id} · ${states[item.state] || item.state} · ${item.trigger==='daily'?'定时':'手动'}`))
      row.append(el('p','muted',`${time(item.createdAt)} · 关联反馈：${item.feedbackIds?.join('、') || ''}`))
      if(item.summary)row.append(el('p','feedback-text',item.summary))
      if(item.error)row.append(el('p','form-notice bad',item.error))
      row.append(el('p','muted',`验证：JavaScript 语法 ${item.validation?.syntax || 'not-run'}；未自动执行修改后的代码、构建或业务回归测试。`))
      for(const file of item.files || []) {
        const detail=el('details','source-review');detail.append(el('summary',null,file.path))
        const diff=el('pre','proposal-diff')
        for(const line of diffLines(file.original,file.updated))diff.append(el('span',`diff-line ${line.kind}`,`${line.kind==='added'?'+':line.kind==='removed'?'−':' '} ${line.text}\n`))
        detail.append(diff);row.append(detail)
      }
      const actions=el('div','actions')
      if(item.state==='proposed')actions.append(button('应用前端修复（需确认）',()=>{
        if(!window.confirm('确认应用这份已审阅的前端修复？仅静态检查，不代表业务正确。会保存原文备份；开发模式可能触发页面热刷新，未保存输入可能清空。'))return
        void perform(async()=>{await call('ai_feedback_apply',{repairId:item.id});feedback.set('前端修复已应用，原文备份保留。请验证实际操作流程。','ok')})
      }))
      if(['applied','recovery-required'].includes(item.state))actions.append(button('回滚前端修复',()=>{
        if(!window.confirm('确认恢复此修复的原文？如果源码后来又有修改，会拒绝覆盖。'))return
        void perform(async()=>{await call('ai_feedback_rollback',{repairId:item.id});feedback.set('已回滚前端修复。','ok')})
      }))
      row.append(actions);repairs.append(row)
    }
    if(!data.repairs.length)repairs.append(el('p','muted','尚无修复任务。'))
    enabled.checked=data.schedule.enabled
    schedule.textContent=`${data.sourceReadOnly?'安装版只能审阅修复方案，不能直接修改应用源码；请在开发项目中应用并重新打包。 ':''}本地时间 20:00 检查；当天已启动日期：${data.schedule.lastRunDay || '无'}。源代码、Rust、凭据设置、运行器和测试断言均有修改范围限制。`
    sync()
  }
  async function load() {
    if(loading)return
    loading=true;sync()
    try {
      const current=await call('ai_feedback_list',{})
      data={feedback:current.feedback || [],repairs:current.repairs || [],schedule:current.schedule || data.schedule,sourceReadOnly:current.sourceReadOnly===true}
      render()
    } catch(error) {feedback.set(error,'bad')}
    finally {loading=false;sync()}
  }
  async function perform(action) {
    if(busy)return
    busy=true;sync()
    try {await action();await load()}
    catch(error) {feedback.set(error,'bad')}
    finally {busy=false;sync()}
  }
  form.addEventListener('submit',event=>{
    event.preventDefault()
    if(busy)return
    if(!text.input.value.trim())return feedback.set('请填写反馈内容。','bad')
    void perform(async()=>{
      await call('ai_feedback_create',{title:title.input.value.trim(),text:text.input.value.trim(),source:String(getSource()).slice(0,300)})
      title.input.value='';text.input.value='';feedback.set('反馈已保存，可立即处理或等待晚上 20:00。','ok')
    })
  })
  enabled.addEventListener('change',()=>{const value=enabled.checked;void perform(async()=>{await call('ai_feedback_config',{enabled:value});feedback.set(value?'已开启每天 20:00 处理。':'已关闭定时处理。','ok')})})
  subscribe('ai-feedback-event',()=>{if(!root.hidden)void load()})
  setInterval(()=>{if(!root.hidden && data.repairs.some(item=>activeStates.has(item.state)))void load()},1500)
  sync()
  return {root,load,sync}
}
