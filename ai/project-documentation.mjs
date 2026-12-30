import { createHash } from 'node:crypto'

export const operationSections = ['当前范围','列表','新建','编辑','判定表','状态迁移','提交内容','详情','生命周期','审核说明']
export const documentationGuidance = `同时返回 documentation 结构化设计说明，由宿主生成文档。operations 按当前范围、列表、新建、编辑、判定表、状态迁移、提交内容、详情、生命周期、审核说明分类，每项 {text,source}，source 写所选来源中的文件行号、需求段落或页面观察位置。只填写有证据的条目，不适用或未知留空，不复制示例业务。pages 每项 {url,title,source}，只命名有依据的被测页面。cases 每项 {specPath,title,module,feature,priority,source,description,preconditions,ruleSource,ruleExpected,codeBehavior}；title 必须等于完整 describe/it 标题（用 " / " 连接），priority 为 P0/P1/P2 或空，preconditions 为字符串数组。规则来源和规则判定只使用独立需求/已确认规则；没有则留空，代码只能进入 codeBehavior，不判定已执行或评审通过。PNG 只根据最终规格中的页面访问、操作和断言顺序绘制，不编造跨用例依赖。`

export function documentationRevision(files) {
  return createHash('sha256').update(JSON.stringify(files.filter(file=>file.path.includes('.cy.')).map(({path,content})=>({path,content})).sort((a,b)=>a.path.localeCompare(b.path)))).digest('hex')
}

export function validateDocumentation(input, files) {
  if(input == null)return undefined
  const fail=()=>{throw new Error('文档设计说明无效：请提供有来源的操作流程和关联当前规格的用例说明（最多 256 KiB）')}
  if(typeof input!=='object'||Array.isArray(input)||Buffer.byteLength(JSON.stringify(input))>256*1024)fail()
  const text=(value,max=6000)=>{if(value===undefined)return '';if(typeof value!=='string'||value.length>max)fail();return value.trim()}
  const list=(value,max,convert)=>{if(value===undefined)return [];if(!Array.isArray(value)||value.length>max)fail();return value.map(item=>{if(!item||typeof item!=='object'||Array.isArray(item))fail();return convert(item)})}
  const sourced=item=>{const entry={text:text(item.text),source:text(item.source)};if(!entry.text||!entry.source)fail();return entry}
  const operations={}
  if(input.operations!==undefined && (!input.operations||typeof input.operations!=='object'||Array.isArray(input.operations)))fail()
  for(const section of operationSections)operations[section]=list(input.operations?.[section],100,sourced)
  const pages=list(input.pages,100,item=>{const page={url:text(item.url,2048),title:text(item.title,500),source:text(item.source)};if(!page.url||!page.title||!page.source)fail();return page})
  const paths=new Set(files.map(file=>file.path)),seen=new Set()
  const cases=list(input.cases,1000,item=>{
    const result=Object.fromEntries(['specPath','title','module','feature','priority','source','description','ruleSource','ruleExpected','codeBehavior'].map(key=>[key,text(item[key])]))
    if(!paths.has(result.specPath)||!result.title||!result.source||!['','P0','P1','P2'].includes(result.priority))fail()
    if(result.ruleExpected&&!result.ruleSource)fail()
    if(item.preconditions!==undefined&&(!Array.isArray(item.preconditions)||item.preconditions.length>100))fail()
    result.preconditions=(item.preconditions||[]).map(value=>text(value))
    const key=JSON.stringify([result.specPath,result.title]);if(seen.has(key))fail();seen.add(key)
    return result
  })
  return {operations,pages,cases}
}

// Parsing display labels never evaluates source. Only explicit visits establish page transitions.
export function commandLabel(raw) {
  const match=raw.match(/^(\w+)\s*(.*)$/s)
  if(!match)return {method:'',args:[]}
  try{return {method:match[1],args:JSON.parse(`[${match[2].replace(/ \{(?:force|timeout):.*\}$/,'')}]`)}}
  catch{return {method:match[1],args:[]}}
}

export function casePageFlow(test, baseUrl, pages=[]) {
  const route=value=>{
    if(typeof value!=='string'||!value)return '页面未明确'
    if(value.includes('<baseUrl>'))return value.replace('<baseUrl>',baseUrl||'<baseUrl>')
    try {return new URL(value,baseUrl||undefined).href} catch{return value}
  }
  const pageFor=url=>({key:route(url),title:pages.find(page=>route(page.url)===route(url))?.title||route(url)})
  const visits=[]
  for(const phase of test.phases)for(const raw of (phase.chains?.length?phase.chains.flat():phase.steps)){
    const call=commandLabel(raw)
    if(call.method==='visit')visits.push({...pageFor(call.args[0]),phase:phase.name})
  }
  return visits.length?visits:[{key:'页面未明确',title:'页面未明确（规格无显式访问）',phase:'test'}]
}
