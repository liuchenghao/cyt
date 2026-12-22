import { call } from './api.js'
import { el, button, notice } from './ui.js'

const time=value=>{const date=new Date(value);return Number.isFinite(date.getTime())?date.toLocaleString('zh-CN'):''}
const labels={operations:'操作日志',feedback:'反馈记录',updates:'更新日志'}
const statuses={pending:'待处理',resolved:'已解决',queued:'已排队',running:'AI 分析中',proposed:'待审阅（未应用）',failed:'失败',cancelled:'已取消',
  applying:'正在应用',applied:'已应用', 'rolling-back':'正在回滚','rolled-back':'已回滚','recovery-required':'需要恢复检查'}

function formatEntry(item,kind) {
  if(kind==='operations')return `${time(item.createdAt)} [${item.status}] ${item.action}${item.jobId?` #${item.jobId}`:''}\n${[item.spec,item.test,item.source,item.instructionSummary,item.summary].filter(Boolean).join(' · ')}`
  if(kind==='feedback')return `${time(item.createdAt)} [${statuses[item.state] || item.state}] ${item.title || item.id} #${item.id}\n${item.source || ''}\n${item.text}${item.repairId?`\n关联修复：${item.repairId}`:''}`
  return `${time(item.updatedAt || item.createdAt)} [${statuses[item.state] || item.state}] ${item.id} · ${item.trigger==='daily'?'定时':'手动'}\n${[item.summary,item.error].filter(Boolean).join('\n')}\n关联反馈：${item.feedbackIds?.join('、') || '无'}\n修改文件：${item.files?.join('、') || '无'}\n验证：语法 ${item.validation?.syntax || 'not-run'}；构建 ${item.validation?.build || 'not-run'}；业务回归 ${item.validation?.businessRegression || 'not-run'}`
}

export function createOperationLogs({onReview=()=>{}}={}) {
  const root=el('section','workspace-view operation-logs-view');root.hidden=true
  const heading=el('header','view-heading')
  heading.append(el('h1',null,'日志'),el('p','muted','分类查看本机保留的操作、反馈和 AI 修复记录，每页 20 条，最新记录在前。更新日志仅记录真实修复任务，不代表安装包发布；待审阅方案尚未应用。'))
  const tabs=el('nav','actions log-tabs');tabs.setAttribute('role','tablist');tabs.setAttribute('aria-label','日志分类')
  const tabButtons=new Map()
  const pages=new Map(Object.keys(labels).map(kind=>[kind,{page:1,total:0,totalPages:1,entries:[],directory:''}]))
  let active='operations',loading=false
  for(const [kind,label] of Object.entries(labels)) {
    const node=button(label,()=>select(kind));node.id=`log-tab-${kind}`
    node.setAttribute('role','tab');node.setAttribute('aria-controls','log-records')
    tabButtons.set(kind,node);tabs.append(node)
  }
  const toolbar=el('div','actions')
  const refresh=button('刷新日志',()=>load())
  const feedback=notice();toolbar.append(refresh)
  const controls=el('div','log-controls');controls.append(tabs,toolbar)
  const history=el('section','card log-history');history.id='log-records';history.setAttribute('role','tabpanel')
  const logPath=el('p','muted')
  const logText=el('div','log-entries');logText.tabIndex=0
  const pager=el('nav','actions log-pagination');pager.setAttribute('aria-label','日志分页')
  const first=button('首页',()=>load(1)),previous=button('上一页',()=>load(pages.get(active).page-1))
  const next=button('下一页',()=>load(pages.get(active).page+1)),last=button('末页',()=>load(pages.get(active).totalPages))
  const count=el('span','muted');count.setAttribute('role','status')
  pager.append(first,previous,count,next,last)
  history.append(logPath,logText,pager)
  root.append(heading,controls,feedback.node,history)

  function sync() {
    const current=pages.get(active)
    for(const [kind,node] of tabButtons) {
      node.disabled=loading;node.classList.toggle('active',kind===active)
      node.setAttribute('aria-selected',String(kind===active));node.tabIndex=kind===active?0:-1
    }
    history.setAttribute('aria-labelledby',`log-tab-${active}`)
    history.setAttribute('aria-busy',String(loading))
    refresh.disabled=loading
    for(const node of logText.querySelectorAll('button'))node.disabled=loading
    first.disabled=previous.disabled=loading || current.page<=1
    next.disabled=last.disabled=loading || current.page>=current.totalPages
    count.textContent=`共 ${current.total} 条 · 第 ${current.page} / ${current.totalPages} 页 · 每页 20 条`
  }
  function render() {
    const current=pages.get(active)
    logPath.textContent=`本机日志目录：${current.directory || '未知'}`
    logText.setAttribute('aria-label',active==='operations'?'用户操作日志':labels[active])
    logText.replaceChildren()
    for(const item of current.entries) {
      const row=el('article');row.append(el('pre','stream-output',formatEntry(item,active)))
      if(active==='updates') {
        if(item.state==='proposed')row.append(el('p','form-notice','仅生成待审阅方案，尚未修改源码，页面不会变化。请前往反馈页审阅；安装版需在开发项目应用后重新打包并安装。'))
        const review=button(item.state==='proposed'?'审阅修复方案':'查看修复详情',()=>onReview(item.id))
        review.setAttribute('aria-label',`${review.textContent} ${item.id}`);review.disabled=loading
        row.append(review)
      }
      if(logText.childNodes.length)logText.append('\n\n')
      logText.append(row)
    }
    if(!current.entries.length)logText.append(el('p','muted',`尚无${labels[active]}。`))
    logText.scrollTop=0
    sync()
  }
  function select(kind) {
    if(loading || active===kind)return
    active=kind;render();void load()
  }
  tabs.addEventListener('keydown',event=>{
    if(loading || !['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return
    event.preventDefault()
    const keys=[...tabButtons.keys()],index=keys.indexOf(active)
    const target=event.key==='Home'?keys[0]:event.key==='End'?keys[keys.length-1]:keys[(index+(event.key==='ArrowRight'?1:keys.length-1))%keys.length]
    select(target);tabButtons.get(target).focus()
  })
  async function load(page=pages.get(active).page) {
    if(loading)return
    loading=true;sync();feedback.set('正在读取日志…')
    try {
      const request={page,pageSize:20}
      const result=active==='operations'?await call('ai_operation_list',request):await call('ai_feedback_history',{...request,kind:active})
      const entries=active==='operations'?result.operations:result.entries
      if (!Array.isArray(entries) || !Number.isInteger(result.total) || result.total<0 || !Number.isInteger(result.page) || result.page<1
        || !Number.isInteger(result.totalPages) || result.totalPages<result.page) throw new Error('日志服务未返回有效分页，请更新或重启应用后重试。')
      pages.set(active,{page:result.page,total:result.total,totalPages:result.totalPages,
        entries,directory:result.operationsDirectory})
      render();feedback.set()
    } catch(error) {feedback.set(error,'bad')}
    finally {loading=false;sync()}
  }
  window.addEventListener('operation-log-error',event=>feedback.set(event.detail,'bad'))
  render()
  return {root,load}
}
