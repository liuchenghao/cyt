import { buildXmind, renderFlowPngPages } from './render-project-artifacts.mjs'
import { businessDocumentModel, businessMermaid, topic } from './business-document-model.mjs'
import { validateDocumentation } from './project-documentation.mjs'
const md = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/[|`]/g, '\\$&').replace(/\r?\n/g, ' ')
const numbered = values => values.map((value,index)=>`${index+1}. ${md(value)}`)
const outline = (nodes,depth=0) => nodes.flatMap(node=>[`${'  '.repeat(depth)}- ${md(node.title)}${node.note?`（${md(node.note)}）`:''}`,...outline(node.children||[],depth+1)])

export function buildProjectArtifacts(project, design, secret = '') {
  if (!Array.isArray(design) || !design.length || design.length > 50 || JSON.stringify(design).length > 2 * 1024 * 1024) throw new Error('项目文档设计数据为空或超过限制')
  const expected = project.files.filter(file => file.path.includes('.cy.')).map(file => file.path)
  if (design.length !== expected.length || new Set(design.map(spec => spec.path)).size !== expected.length) throw new Error('项目文档必须覆盖当前全部规格')
  const clean = value => (secret ? String(value).replaceAll(secret, '<REDACTED>') : String(value)).toWellFormed()
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, char=>`\\u${char.charCodeAt(0).toString(16).padStart(4,'0')}`)
  const specs = design.map(spec => {
    if (!project.files.some(file => file.path === spec.path) || !Array.isArray(spec.cases) || !spec.cases.length) throw new Error('项目文档与当前规格不匹配')
    return { path: clean(spec.path), cases: spec.cases.map(test => ({ title: clean(test.title),
      phases: test.phases.map(phase => ({ name: phase.name, steps: phase.steps.map(clean),
        ...(phase.chains ? {chains:phase.chains.map(chain=>chain.map(clean))} : {}) })) })) }
  })
  const title = clean(project.projectName || '自动化测试项目')
  const count = specs.reduce((total, spec) => total + spec.cases.length, 0)
  const notice = '本文件依据最终 Cypress 规格与带来源的设计说明生成，尚未执行；设计说明及来源仍待评审。用例以文字说明操作与断言；不同执行链重置定位主体。动态地址以 baseUrl 配置占位表示。未提供独立需求规则时，预期仅转述规格断言；无法解读的行为标注待确认，原始命令保留供核对。'
  const cases = [`# ${md(title)} · 测试用例文档`, '', notice, '', `- 规格数：${specs.length}`, `- 用例数：${count}`, `- 来源：${md(clean(project.source || '未记录'))}`, `- 页面：${md(clean(project.baseUrl || '未指定'))}`, '', '## 提案摘要（仅供参考）', '', md(clean(project.summary)), '']
  const documentation=JSON.parse(clean(JSON.stringify(validateDocumentation(project.documentation,project.files)||{})))
  const model=businessDocumentModel({...project,baseUrl:clean(project.baseUrl||'')},specs,Object.keys(documentation).length?documentation:undefined)
  const images=[]
  let imageBytes=0
  for(const png of renderFlowPngPages({title,business:true,pages:model.pages,records:model.records})) {
    if(!png.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw new Error('流程图产物格式无效')
    imageBytes+=png.length
    if(imageBytes>32*1024*1024)throw new Error('分页流程图合计超过 32 MiB，请按模块拆分项目')
    const suffix=images.length?`-${String(images.length+1).padStart(2,'0')}`:''
    images.push({path:`docs/项目流程${suffix}.png`,mime:'image/png',encoding:'base64',content:png.toString('base64')})
  }
  const links=images.map((file,index)=>`![页面与用例执行流程${images.length>1?` · 第 ${index+1}/${images.length} 页`:''}](${file.path.slice(5)})`)
  const flow = [`# ${md(title)} · 项目流程`, '', notice, '', '## 页面与用例执行流程', '',
    '页面连线表示用例关联；用例内部按最终规格中的前置、操作、断言、清理顺序展开。编号用于文档定位，跨用例独立执行，不表示业务依赖或运行器实际调度顺序。只有显式 visit 能确立页面切换；点击后的隐式跳转、条件分支和动态回调未能确认时需核验。', '',
    links.join('\n\n'), '', '```mermaid', businessMermaid(model), '```', '', '## 操作流程设计', '']
  for(const section of model.operations) {
    flow.push(`### ${md(section.title)}`,'',...outline(section.children),'')
  }
  for(const record of model.records) {
    const n=record.narrative
    cases.push(`## ${record.id} · ${md(record.title)}`, '',
      `- 模块：${md(record.module)}`,`- 功能点：${md(record.feature)}`,`- 优先级：${record.priority||'待评定'}`,`- 规格：${md(record.specPath)}`,`- 设计来源（待评审）：${md(record.source)}`, '- 执行状态：未执行', '',
      '### 用例说明','',md(n.description),'','### 前置条件','',...numbered([...record.preconditions,...n.before]),'',
      '### 测试步骤','',...numbered(n.steps),'','### 预期结果','',
      `- 规则来源：${md(record.ruleSource)}`,`- 规则判定：${md(record.ruleExpected)}`,`- 代码行为：${md(record.codeBehavior)}`,'- 结论（静态审核）：待评审','',...numbered(n.expected),'',
      ...(n.cleanup.length?['### 清理操作','',...numbered(n.cleanup),'']:[]),
      '<details><summary>原始解析依据（供核对执行链、参数与断言）</summary>','',...n.evidence.map(step=>`- ${md(step)}`),'','</details>','')
    flow.push(`## ${record.id} · ${md(record.title)}`,'',`用例说明：${md(n.description)}`,'',`页面路径：${record.pages.map(page=>md(page.title)).join(' → ')}`,'',
      '**执行顺序（包含断言与清理）**','',...numbered(record.sequence.map(event=>event.text.replace(/^\d+\. /,''))), '','**预期结果**','',...numbered(n.expected),'')
  }
  flow.push('[完整测试用例文档](测试用例.md)','')
  const tree={sheets:[{title:'操作流程',root:topic(title,model.operations)},{title:'测试用例',root:topic(`${title} · 全量测试用例`,model.testTopics)}]}
  const xmind = buildXmind(tree)
  if (xmind.subarray(0, 2).toString() !== 'PK') throw new Error('XMind 产物格式无效')
  const artifacts = [
    { path: 'docs/测试用例.md', mime: 'text/markdown', encoding: 'utf8', content: cases.join('\n') },
    { path: 'docs/项目流程.md', mime: 'text/markdown', encoding: 'utf8', content: flow.join('\n') },
    ...images,
    { path: 'docs/业务流程与测试点.xmind', mime: 'application/x-xmind', encoding: 'base64', content: xmind.toString('base64') },
  ]
  if (artifacts.reduce((bytes, file) => bytes + (file.mime==='image/png'?0:artifactBytes(file).length), 0) > 4 * 1024 * 1024) throw new Error('Markdown 与 XMind 文档合计超过 4 MiB')
  return artifacts
}

export function artifactBytes(file) {
  return Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8')
}
