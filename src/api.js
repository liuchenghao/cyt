import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

export const desktop = Boolean(window.__TAURI_INTERNALS__?.invoke)
const bridge = 'http://127.0.0.1:14721'
const handlers = new Map()
let source

async function send(command, args) {
  if (desktop) {
    if (command.startsWith('ai_feedback_') || command.startsWith('ai_operation_')) return invoke('feedback_command',{command,request:args || {}})
    if (command.startsWith('ai_config_package_') || command==='ai_config_plugin_toggle') return invoke('ai_config_package_command',{command,request:args || {}})
    return invoke(command, args)
  }
  let response
  try {
    response = await fetch(`${bridge}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command, args: args ?? {} }),
    })
  } catch {
    throw new Error('命令通道没有就绪。请等 ttt 窗口启动后再刷新。')
  }
  const body = await response.json()
  if (!response.ok || !body.ok) throw new Error(body.error || `命令通道响应失败 (${response.status})`)
  return body.data
}

const tracked = new Set(['open_project','run_specs','pause_run','resume_run','stop_run','probe_page_url','navigate_test_page',
  'generate_project_documents','ai_settings_save','ai_generate','ai_adjust','ai_apply','ai_page_apply','ai_cancel',
  'ai_project_generate','ai_project_update','ai_project_save','ai_project_prepare','ai_feedback_create','ai_feedback_config',
  'ai_qa_explore','ai_qa_generate','ai_qa_observe','ai_cypress_install',
  'ai_feedback_run','ai_feedback_cancel','ai_feedback_apply','ai_feedback_rollback','ai_feedback_source_set','ai_feedback_style_apply','ai_feedback_style_rollback',
  'ai_config_package_install','ai_config_package_disable','ai_config_package_rollback','ai_config_plugin_toggle'])
let auditQueue=Promise.resolve()
let queued=0
let lastAuditWarning=0
function auditWarning() {
  if(Date.now()-lastAuditWarning<60000)return
  lastAuditWarning=Date.now()
  window.dispatchEvent(new CustomEvent('operation-log-error',{detail:'部分操作日志未写入（超时、队列已满或存储失败），原操作结果未改变。请检查日志目录和命令通道。'}))
}
function writeAudit(entry) {
  let timer
  const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('操作日志写入超时')),5000)})
  return Promise.race([send('ai_operation_record',entry),deadline]).finally(()=>clearTimeout(timer))
}
const summary = (value,limit=900) => {
  const text=String(value ?? '')
  if (/<[^>]*>|\b(?:describe|it)\s*\(|\bcy\.[a-z]+\s*\(|=>/i.test(text)) return '内容含源码或页面标记，已省略，仅保留操作元数据'
  return text.length>limit?'内容过长，已省略，仅保留操作元数据':text
}

export function recordOperation(data) {
  if(queued>=100){auditWarning();return Promise.resolve(null)}
  queued++
  const entry={action:data.action,status:data.status || 'started'}
  for(const key of ['jobId','spec','test','source','instructionSummary','summary'])if(data[key])entry[key]=summary(data[key],key==='jobId'?200:['spec','test','source'].includes(key)?300:900)
  const operation=auditQueue.then(()=>writeAudit(entry)).catch(()=>{
    auditWarning()
    return null
  }).finally(()=>queued--)
  auditQueue=operation
  return operation
}

export async function call(command,args) {
  if(!tracked.has(command))return send(command,args)
  const request=args?.request || args || {}
  const stepDescriptions=Array.isArray(request.steps)?request.steps.filter(step=>step.description).map(step=>`步骤 ${step.index}: ${step.description}`):[]
  const page=request.pageContext?.requestedPage ?? request.pageContext
  let pageUrl=''
  if(page && typeof page==='object' && typeof page.url==='string') {
    try { const url=new URL(page.url);if(['http:','https:'].includes(url.protocol)&&!url.username&&!url.password)pageUrl=`指定页面: ${url.origin}${url.pathname}` }catch { /* Only log valid credential-free URL metadata. */ }
  }
  const pageDescription=page && typeof page==='object' && typeof page.description==='string'?`页面说明: ${page.description}`:''
  const metadata={action:command,jobId:request.id || request.runId || request.repairId || args?.id,
    spec:request.spec || request.untilSpec,test:request.test || request.untilTest,
    source:command==='ai_feedback_source_set'?'desktop':request.project || args?.path || 'desktop',
    instructionSummary:[request.instruction || request.caseDescription || '',pageDescription,pageUrl,...stepDescriptions].filter(Boolean).map(value=>summary(value)).join('；'),
    summary:[request.sources?.join?.('+') || '',request.round?`第 ${request.round} 轮`:''].filter(Boolean).join('；')}
  void recordOperation({...metadata,status:'started'})
  try {
    const result=await send(command,args)
    void recordOperation({...metadata,status:'completed'})
    return result
  } catch(error) {
    void recordOperation({...metadata,status:/取消/.test(String(error))?'cancelled':'failed',summary:String(error)})
    throw error
  }
}

const observed=new Set()
function auditEvent(event) {
  if(!event?.id || !['started','model','tool_execution_start','tool_execution_end','finalizing','repairing','output_limit','response','completed','cancelled','error'].includes(event.type))return
  const key=JSON.stringify([event.id,event.type,event.toolName,event.path,event.stopReason,event.responseChars,event.text])
  if(observed.has(key))return
  observed.add(key);if(observed.size>2000)observed.delete(observed.values().next().value)
  const detail=event.type==='model'?`${event.provider} / ${event.model}`:event.type==='response'
    ? `结束原因 ${event.stopReason}；输出 ${event.outputTokens ?? '未知'} Token（推理 ${event.reasoningTokens ?? '未知'}）；请求上限 ${event.maxOutputTokens ?? '未知'}`
    : event.type.startsWith('tool_')?`${event.toolName || ''} ${event.path || ''}`:event.text || event.type
  void recordOperation({action:`ai.${event.type}`,status:event.type==='error'?'failed':event.type==='cancelled'?'cancelled':event.type==='completed'?'completed':'running',
    jobId:event.id,spec:event.spec,test:event.test,source:'ai-session',summary:detail})
}

// Keep one browser event stream for both runner and AI subscribers.
export function subscribe(name, handler, onError = console.error) {
  if (desktop) {
    let disposed = false
    let unlisten
    listen(name, (message) => { if(name==='ai-event')auditEvent(message.payload);handler(message.payload) }).then((dispose) => {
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
        if(event==='ai-event')auditEvent(data.payload ?? data.data ?? data)
        for (const callback of handlers.get(event) || []) callback(data.payload ?? data.data ?? data)
      } catch (error) { onError(`日志无法解析：${error}`) }
    }
    source.addEventListener('ai-event', (message) => {
      try {
        const payload=JSON.parse(message.data);auditEvent(payload)
        for (const callback of handlers.get('ai-event') || []) callback(payload)
      } catch (error) { onError(`AI 日志无法解析：${error}`) }
    })
    source.onerror = () => onError('事件通道已断开，正在重连。')
  }
  return () => subscribers.delete(handler)
}
