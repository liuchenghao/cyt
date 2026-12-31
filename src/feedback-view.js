import { call, subscribe, desktop } from './api.js'
import { open, confirm } from '@tauri-apps/plugin-dialog'
import { el, button, field, notice } from './ui.js'
import { diffLines } from './proposal-diff.js'

const states={pending:'待处理',resolved:'已解决',queued:'已排队',running:'AI 正在分析',proposed:'待审阅（未应用）',failed:'失败',cancelled:'已取消',
  applying:'正在应用',applied:'已应用', 'rolling-back':'正在回滚','rolled-back':'已回滚','recovery-required':'需要恢复检查'}
const activeStates=new Set(['queued','running','applying','rolling-back'])
const time=value=>{const date=new Date(value);return Number.isFinite(date.getTime())?date.toLocaleString('zh-CN'):''}

export function createFeedbackView({runner,getSource=()=>''}) {
  const root=el('section','workspace-view feedback-view');root.hidden=true
  const heading=el('header','view-heading')
  heading.append(el('h1',null,'用户反馈'),el('p','muted','反馈保存在本机。每天本地时间 20:00 或手动触发 AI 修复；先审阅方案，再确认应用。安装版可将安全的样式覆盖到本机，也可将界面、Rust 后端和运行器改动应用到已选择的源码项目。'))
  const form=el('form','card feedback-form')
  const title=field('反馈标题（可选）');title.input.maxLength=200
  const text=field('问题、复现步骤与期望结果',{tag:'textarea',rows:5,placeholder:'说明在哪个页面做了什么操作、实际结果和期望结果。请勿填写密码、API Key 或其他凭据。'})
  text.input.maxLength=8000;text.input.setAttribute('aria-label','用户反馈内容')
  const submit=button('提交反馈',null,'primary');submit.type='submit'
  const feedback=notice();form.append(title.wrapper,text.wrapper,submit,feedback.node)
  const toolbar=el('div','actions card')
  const enabled=el('input');enabled.type='checkbox';enabled.setAttribute('aria-label','每天20点处理反馈')
  const scheduleLabel=el('label','check-label');scheduleLabel.append(enabled,el('span',null,'每天 20:00 自动处理'))
  const sourceStatus=el('p','muted')
  const chooseSource=button('选择源码项目',async()=>{
    try {
      if(!desktop)return feedback.set('请在桌面应用中选择源码目录。','bad')
      const selected=await open({directory:true,multiple:false,defaultPath:data.sourceWorkspace || undefined})
      if(typeof selected==='string') {await call('ai_feedback_source_set',{path:selected});await load()}
    } catch(error) {feedback.set(error,'bad')}
  })
  const clearSource=button('清除源码项目',()=>perform(async()=>{await call('ai_feedback_source_set',{path:null});feedback.set('已清除源码项目选择。')}))
  const run=button('立即使用 AI 处理',()=>perform(async()=>{
    const feedbackIds=[...entries.querySelectorAll('input:checked')].map(input=>input.value)
    const result=await call('ai_feedback_run',feedbackIds.length?{feedbackIds}:{})
    feedback.set(result.state==='skipped'?`暂未启动：${result.reason==='busy'?'当前测试或 AI 操作仍在进行':'没有待处理反馈或已有待审阅方案'}`:'反馈修复已排队，可在下方查看进度。',result.state==='skipped'?'':'ok')
  }),'primary')
  const cancel=button('取消反馈修复',()=>perform(async()=>{await call('ai_feedback_cancel',{});feedback.set('已请求取消，反馈会保留。')}))
  const refresh=button('刷新反馈',()=>load())
  const schedule=el('p','muted')
  toolbar.append(scheduleLabel,run,cancel,refresh,chooseSource,clearSource)
  const pending=el('section','card');pending.append(el('h3',null,'反馈记录（勾选后可手动重新处理）'))
  const entries=el('div','feedback-entries');pending.append(entries)
  const proposals=el('section','card');proposals.append(el('h3',null,'AI 应用修复方案'))
  const repairs=el('div','feedback-repairs');proposals.append(repairs)
  root.append(heading,form,toolbar,sourceStatus,schedule,pending,proposals)
  let busy=false,loading=false,reviewId=''
  const repairNotices=new Map()
  let data={feedback:[],repairs:[],schedule:{enabled:true,hour:20,minute:0,lastRunDay:null}}
  const installedStyle=el('style');installedStyle.id='ttt-installed-style-overrides'
  let styleRequest=0
  async function loadInstalledStyle() {
    const request=++styleRequest
    const value=await call('ai_feedback_style_get',{})
    if(request===styleRequest)setInstalledStyle(value.css || '')
  }
  function setInstalledStyle(css='') {
    installedStyle.textContent=css
    if(css && !installedStyle.isConnected)document.head.append(installedStyle)
    else if(!css)installedStyle.remove()
  }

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
    chooseSource.disabled=busy || loading || host || running
    clearSource.disabled=busy || loading || host || running || (!data.sourceWorkspace && !data.sourceWorkspaceError)
    for(const node of repairs.querySelectorAll('button')) {
      const reason=busy || loading?'正在处理，请稍候。':host?'测试或页面操作正在进行，请结束后重试。':running?'AI 修复正在进行，请完成或取消后重试。':node.dataset.blockReason || ''
      node.disabled=Boolean(reason);node.title=reason
    }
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
    const expanded=new Map([...repairs.children].map(row=>[row.dataset.repairId,row.open]))
    const retained=new Set(data.repairs.map(item=>item.id))
    for(const id of repairNotices.keys())if(!retained.has(id))repairNotices.delete(id)
    repairs.replaceChildren()
    for(const item of [...data.repairs].reverse()) {
      const row=el('details','feedback-repair');row.dataset.repairId=item.id;row.open=expanded.get(item.id) ?? (activeStates.has(item.state) || item.state==='proposed')
      const summary=el('summary')
      const label=el('span','feedback-repair-title',`${item.id} · ${states[item.state] || item.state} · ${item.trigger==='daily'?'定时':'手动'}`)
      label.title=label.textContent;summary.append(label)
      summary.dataset.repairId=item.id;row.append(summary)
      row.append(el('p','muted',`${time(item.createdAt)} · 关联反馈：${item.feedbackIds?.join('、') || ''}`))
      const operationNotice=repairNotices.get(item.id) || notice()
      repairNotices.set(item.id,operationNotice);row.append(operationNotice.node)
      if(item.state==='proposed')row.append(el('p','form-notice',data.sourceReadOnly && !data.sourceWorkspace
        ?'待审阅方案尚未应用，页面不会变化。安装版可对匹配版本的 CSS 方案应用本机样式覆盖；界面 JavaScript、Rust 后端和运行器修改需要所选源码项目，并须重建、安装新版。'
        :'仅生成待审阅方案，尚未修改源码，页面不会变化。展开文件差异并审阅；确认后可写入所选源码项目，运行中的安装版需重新构建并安装。'))
      if(item.localStyleApplied)row.append(el('p','form-notice',data.installedStyleStale
        ?'安装版样式基线已变化，因此覆盖当前未加载。可撤销覆盖，或针对当前版本重新生成方案。'
        :'本机样式覆盖已生效；只影响界面 CSS，不代表源码或安装包已更新。'))
      if(item.summary)row.append(el('p','feedback-text',item.summary))
      if(item.error)row.append(el('p','form-notice bad',item.error))
      if(item.error?.includes('<=500 lines'))row.append(el('p','form-notice bad','该记录由旧版 AI 运行资源生成。请完全退出并重启当前应用后重新处理反馈；安装版需要更新完整应用包。'))
      const styleOnly=item.files?.length>0 && item.files.every(file=>file.path.endsWith('.css'))
      row.append(el('p','muted',styleOnly?'样式无需验证；未自动构建或执行业务回归测试。':`验证：JavaScript 语法 ${item.validation?.syntax || 'not-run'}；CSS 样式无需验证；未自动执行修改后的代码、构建或业务回归测试。`))
      for(const file of item.files || []) {
        const detail=el('details','source-review');detail.append(el('summary',null,file.path))
        const diff=el('pre','proposal-diff')
        for(const line of diffLines(file.original,file.updated))diff.append(el('span',`diff-line ${line.kind}`,`${line.kind==='added'?'+':line.kind==='removed'?'−':' '} ${line.text}\n`))
        detail.append(diff);row.append(detail)
      }
      const actions=el('div','actions')
      actions.addEventListener('click',event=>{event.preventDefault();event.stopPropagation()})
      actions.addEventListener('keydown',event=>event.stopPropagation())
      const sourceReason=item.sourceApplyReason ?? (data.sourceReadOnly && !data.sourceWorkspace?'请选择源码项目，再重新生成该项目的方案。':item.sourceMatchesWorkspace===false?'方案来自其他源码项目，请选择原项目或重新生成。':'')
      if(['proposed','rolled-back'].includes(item.state)) {
        const apply=button(data.sourceWorkspace?'应用到所选源码项目（需确认）':'应用到当前源码项目（需确认）',()=>{
          confirmOperation(`确认将这份方案写入${data.sourceWorkspace?'所选源码项目':'当前源码项目'}？只做静态检查，不代表功能正确；不会更新运行中的安装版。`,async()=>{await call('ai_feedback_apply',{repairId:item.id});feedback.set('方案已写入源码项目并保留原文备份。JavaScript/Rust 变更须按平台构建、安装并验证。','ok')},operationNotice)
        })
        apply.dataset.blockReason=sourceReason
        if(item.sourceChangedFiles?.length)apply.textContent='应用源码（需确认）'
        if(sourceReason)row.append(el('p','form-notice',`源码应用：${sourceReason}`))
        actions.append(apply)
        const hasCss=item.files?.some(file=>['src/styles.css','src/workspace.css'].includes(file.path))
        if(data.installed && hasCss) {
          const localStyleApplied=item.localStyleApplied
          const style=button(localStyleApplied?'撤销本机样式':'仅应用样式到本机',()=>{
            const rollback=localStyleApplied
            confirmOperation(rollback?'确认撤销这份已应用的本机样式？':'确认仅将方案中的 CSS 写入本机用户数据？样式不做验证，不修改程序文件。',async()=>{
              const result=await call(rollback?'ai_feedback_style_rollback':'ai_feedback_style_apply',{repairId:item.id})
              styleRequest++
              setInstalledStyle(result.css || '')
              feedback.set(rollback?'本机样式已撤销。':'本机样式已生效；重启后保留，不会更新 JavaScript、Rust 或安装包。','ok')
            },operationNotice)
          })
          style.dataset.localStyle='true'
          const styleReason=localStyleApplied?'':item.styleApplyReason || ''
          style.dataset.blockReason=styleReason
          if(styleReason)row.append(el('p','form-notice',`本机样式：${styleReason}`))
          actions.append(style)
        }
        if(item.sourceChangedFiles?.length) {
          const regenerate=button('按当前源码重新生成',()=>{
            void perform(async()=>{
              operationNotice.set('正在按当前源码重新生成方案…')
              const result=await call('ai_feedback_run',{feedbackIds:item.feedbackIds})
              const skipped=result.state==='skipped'
              const message=skipped?'暂未启动：请结束当前操作并检查关联反馈是否仍待处理。':'已按当前源码排队生成新方案，不会直接应用旧方案；生成后请审阅并应用。'
              operationNotice.set(message,skipped?'':'ok');feedback.set(message,skipped?'':'ok')
            },operationNotice)
          })
          regenerate.dataset.blockReason=item.canRegenerate?'':'关联反馈已解决或源码项目不匹配，请检查反馈及源码项目。'
          actions.append(regenerate)
        }
      }
      if(['applied','recovery-required'].includes(item.state)) {
        const rollback=button('回滚源码修改',()=>{
          confirmOperation('确认恢复此方案的原文？如果源码后来又有修改，会拒绝覆盖。',async()=>{await call('ai_feedback_rollback',{repairId:item.id});feedback.set('已回滚源码修改。','ok')},operationNotice)
        })
        rollback.dataset.blockReason=sourceReason
        if(sourceReason)row.append(el('p','form-notice',`源码回滚：${sourceReason}`))
        actions.append(rollback)
      }
      if(actions.childElementCount)summary.append(actions)
      repairs.append(row)
    }
    if(!data.repairs.length)repairs.append(el('p','muted','尚无修复任务。'))
    if(reviewId) {
      const row=[...repairs.children].find(node=>node.dataset.repairId===reviewId)
      if(row) {row.open=true;row.querySelector('summary').focus({preventScroll:true});row.scrollIntoView({block:'start'})}
      else feedback.set('对应修复方案已不在保留记录中，请刷新日志后重新选择。','bad')
      reviewId=''
    }
    enabled.checked=data.schedule.enabled
        sourceStatus.textContent=data.sourceWorkspaceError?'上次选择的源码项目不可用，请重新选择或清除项目。'
          :data.installedStyleStale?'本机样式覆盖与当前安装版的 CSS 基线不一致，已停用；请撤销旧覆盖并针对当前版本重新生成方案。'
          :data.sourceWorkspace
          ?`当前源码项目：${data.sourceWorkspace}。审阅确认后会修改此目录；运行中的安装版不会变化，需按平台重新构建并安装。`
          :data.sourceReadOnly?'安装版可将匹配版本的 CSS 方案应用为本机样式覆盖；选择可信源码项目后，还可生成和应用界面、Rust 后端或运行器修改。'
            :'开发模式使用当前源码项目；应用后请检查页面和运行器。'
        sourceStatus.className=data.sourceWorkspaceError||data.installedStyleStale?'form-notice bad':'muted'
        schedule.textContent=`${data.sourceReadOnly && !data.sourceWorkspace?'选择源码项目后可包含 JavaScript、Rust 后端和运行器源码。 ':''}每天本地时间 20:00 检查；当天已启动日期：${data.schedule.lastRunDay || '无'}。每份方案都需人工审阅与确认。`
    sync()
  }
  async function load() {
    if(loading)return
    loading=true;sync()
    try {
      const current=await call('ai_feedback_list',{})
      data={feedback:current.feedback || [],repairs:current.repairs || [],schedule:current.schedule || data.schedule,
        sourceReadOnly:current.sourceReadOnly===true,sourceWorkspace:current.sourceWorkspace || null,installed:current.installed===true,installedStyleStale:current.installedStyleStale===true,sourceWorkspaceError:current.sourceWorkspaceError || null}
      for(const item of data.repairs)item.localStyleApplied=item.id===current.installedStyleRepairId
      if(data.installed) {
        try {await loadInstalledStyle()}
        catch {feedback.set('读取本机样式覆盖失败；原应用样式仍可使用。','bad')}
      } else setInstalledStyle()
      render()
    } catch(error) {feedback.set(error,'bad')}
    finally {loading=false;sync()}
  }
  function confirmOperation(message,action,status) {
    void perform(async()=>{
      status.set('正在等待确认…')
      const accepted=desktop?await confirm(message,{title:'确认修复操作',kind:'warning',okLabel:'确认',cancelLabel:'取消'}):window.confirm(message)
      if(!accepted) {status.set('已取消本次操作，方案保持不变。');feedback.set('已取消本次操作，方案保持不变。');return}
      status.set('正在执行修复操作…')
      await action()
      status.set(feedback.node.textContent,'ok')
    },status)
  }
  async function perform(action,status=feedback) {
    if(busy)return
    busy=true;sync()
    try {await action();await load()}
    catch(error) {
      status.set(error,'bad')
      if(status!==feedback) {
        feedback.set(error,'bad');const row=status.node.closest('.feedback-repair');if(row)row.open=true
        await load()
      }
    }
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
  if(desktop)void loadInstalledStyle().catch(()=>{})
  setInterval(()=>{if(!root.hidden && data.repairs.some(item=>activeStates.has(item.state)))void load()},1500)
  sync()
  return {root,load,sync,openRepair(id){reviewId=id;void load()},setSourceWorkspace(path){data.sourceWorkspace=path;void load()}}
}
