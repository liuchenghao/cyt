import { caseNarrative } from './case-narrative.mjs'
import { operationSections, casePageFlow } from './project-documentation.mjs'

export const topic = (title, children = [], note = '') => ({title,children,...(note?{note}:{})})
const lines = values => values.map(value=>topic(value))
const phaseNames={before:'全局前置',beforeEach:'用例前置',test:'用例操作',afterEach:'用例清理',after:'全局清理'}

export function businessDocumentModel(project,specs,documentation) {
  const records=[]
  for(const spec of specs)for(const test of spec.cases) {
    const meta=documentation?.cases.find(item=>item.specPath===spec.path&&item.title===test.title)
    const narrative=caseNarrative(test)
    if(meta?.description)narrative.description=meta.description
    const segments=test.title.split(' / ')
    const module=meta?.module||segments.slice(0,-1).join(' / ')||'未分类模块'
    const feature=meta?.feature||'功能点待细分'
    records.push({id:`TC-${String(records.length+1).padStart(3,'0')}`,title:test.title,specPath:spec.path,module,feature,priority:meta?.priority||'',source:meta?.source||`规格：${spec.path} · ${test.title}`,
      ruleSource:meta?.ruleSource||'未提供独立需求或已确认规则',ruleExpected:meta?.ruleExpected||'待确认；不以代码行为代替业务规则',codeBehavior:meta?.codeBehavior||narrative.expected.join('；'),
      preconditions:meta?.preconditions||[],narrative,pages:casePageFlow(test,project.baseUrl,documentation?.pages),
      sequence:narrative.sequence.map((event,index)=>({...event,text:`${index+1}. [${phaseNames[event.phase]||event.phase}${event.kind==='assertion'?' · 核验':''}] ${event.text}`}))})
  }
  const pageMap=new Map()
  for(const record of records)for(const page of record.pages)if(!pageMap.has(page.key))pageMap.set(page.key,{...page,cases:records.filter(item=>item.pages.some(p=>p.key===page.key)).map(item=>item.id)})
  const pages=[...pageMap.values()]
  const unmatched=(documentation?.cases||[]).filter(item=>!records.some(record=>record.specPath===item.specPath&&record.title===item.title))
  const operations=operationSections.map(name=>{
    const entries=documentation?.operations[name]||[]
    const children=entries.map(item=>topic(item.text,[],`来源：${item.source}；待评审的设计说明`))
    const categoryWords={列表:['列表'],新建:['新建','创建'],编辑:['编辑','修改','删除'],详情:['详情']}
    if(!entries.length&&categoryWords[name])for(const record of records) {
      if(categoryWords[name].some(word=>`${record.title} ${record.module} ${record.feature}`.includes(word)))children.push(topic(`规格覆盖：${record.title}`,[topic('前置操作',lines(record.narrative.before)),topic('操作步骤',lines(record.narrative.steps)),topic('脚本预期',lines(record.narrative.expected))],`规格：${record.specPath}；静态提取，页面可达性与业务规则仍需核验`))
    }
    if(!entries.length&&name==='状态迁移')for(const record of records) {
      if(record.pages.length>1)children.push(topic(`${record.id} 显式页面切换：${record.pages.map(page=>page.title).join(' → ')}`,[],`规格：${record.specPath}；只代表 visit 顺序，不推断产品业务状态`))
    }
    if(!entries.length&&name==='生命周期')for(const record of records) {
      const hooks=record.sequence.filter(event=>event.phase!=='test')
      if(hooks.length)children.push(topic(`${record.id} 测试钩子`,lines(hooks.map(event=>event.text)),`规格：${record.specPath}；测试准备与清理，不代表已确认的页面生命周期`))
    }
    if(name==='当前范围')children.push(topic('规格中明确访问的页面',pages.map(page=>topic(page.title,[topic(`关联用例：${page.cases.join('、')}`)]))))
    if(name==='审核说明')children.push(topic('静态设计，尚未执行；规则、优先级及设计来源均待评审'),...unmatched.map(item=>topic(`设计说明未匹配当前用例，已忽略：${item.title}`)))
    if(!children.length)children.push(topic('当前依据未提供此项，待补充或确认不适用'))
    return topic(name,children)
  })
  const groups=new Map()
  for(const record of records){
    if(!groups.has(record.module))groups.set(record.module,new Map())
    const features=groups.get(record.module)
    if(!features.has(record.feature))features.set(record.feature,[])
    const n=record.narrative
    const fields=[topic('前置条件',[
      topic('环境与测试数据',lines(record.preconditions.length?record.preconditions:['未单独提供；浏览器、账号、数据及兼容性矩阵待确认'])),
      topic('脚本前置操作',lines(n.before))]),
    topic('测试步骤',[topic('用例说明',[topic(n.description)]),...lines(n.steps.map((step,index)=>`${index+1}. ${step}`)),...(n.cleanup.length?[topic('清理操作',lines(n.cleanup))]:[])]),
    topic('预期结果',[
      topic('规则来源',[topic(record.ruleSource)]),topic('规则判定',[topic(record.ruleExpected)]),
      topic('代码行为',[topic(record.codeBehavior,[],record.source)]),topic('脚本断言',lines(n.expected)),
      topic('结论（静态审核）',[topic('待评审')]),topic('执行状态',[topic('未执行；实际结果、截图、日志及问题回归记录在运行后保存')])])]
    features.get(record.feature).push({...topic(`${record.id} ${record.title}`,fields,`来源：${record.source}\n规格：${record.specPath}\n原始解析依据：\n${n.evidence.join('\n')}`),...(record.priority?{label:record.priority}:{note:`优先级待评定\n来源：${record.source}\n规格：${record.specPath}\n${n.evidence.join('\n')}`})})
  }
  return {records,pages,operations,testTopics:[...groups].map(([name,features])=>topic(name,[...features].map(([feature,cases])=>topic(feature,cases))))}
}

export function businessMermaid(model) {
  const label=text=>`"${String(text).replace(/[<>]/g,char=>char==='<'?'＜':'＞').replace(/&/g,'＆').replace(/"/g,'#quot;').replace(/[\r\n]/g,' ')}"`
  const output=['flowchart LR','  %% 页面连线表示关联；步骤仅在各自用例内部按规格顺序执行。']
  model.pages.forEach((page,index)=>output.push(`  p${index}[${label(`页面：${page.title}`)}]`))
  model.records.forEach((record,index)=>{
    output.push(`  subgraph c${index}[${label(`${record.id} ${record.title}`)}]`,'    direction TB',`    c${index}s0[${label('开始：独立执行此用例')}]`)
    record.sequence.forEach((event,eventIndex)=>output.push(`    c${index}s${eventIndex+1}[${label(event.text)}]`,`    c${index}s${eventIndex} --> c${index}s${eventIndex+1}`))
    output.push(`    c${index}end[${label('结束：尚未执行，等待运行验证')}]`,`    c${index}s${record.sequence.length} --> c${index}end`,'  end')
    model.pages.forEach((page,pageIndex)=>{if(record.pages.some(p=>p.key===page.key))output.push(`  p${pageIndex} -. 关联 .-> c${index}s0`)})
  })
  return output.join('\n')
}
