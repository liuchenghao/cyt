import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { unzipSync, strFromU8 } from 'fflate'
import { PNG } from 'pngjs'
import { DOMParser } from '@xmldom/xmldom'
import { GeneratedProjectStore } from './projects.mjs'
import { buildSavedDocuments, loadSavedProject } from './saved-project-documents.mjs'
import { artifactBytes } from './project-artifacts.mjs'
import { caseNarrative } from './case-narrative.mjs'
import { renderFlowSvg, businessFlowPages } from './render-project-artifacts.mjs'
import { businessDocumentModel } from './business-document-model.mjs'
import { operationSections, validateDocumentation } from './project-documentation.mjs'

const spec='cypress/e2e/home.cy.js'
const source="describe('home',()=>{beforeEach(()=>{cy.visit('/')});it('标题',()=>{cy.get('h1').should('have.text','Home')})})"
const design=[{path:spec,cases:[{title:'home / 标题',phases:[{name:'beforeEach',steps:['visit "/"']},{name:'test',steps:['get "h1"','should "have.text", "Home"']}]}]}]
function directory(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'cypress-artifacts-test-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root}
function draft(store){return store.add(JSON.stringify({projectName:'首页项目',summary:'接口 secret-key',files:[{path:spec,content:source}]}),{baseUrl:'https://example.test/?auth=secret-key',source:'link'})}
function validateXml(bytes) {
  const document=new DOMParser({onError:level=>{throw new Error(`Invalid XML: ${level}`)}}).parseFromString(strFromU8(bytes),'application/xml')
  assert.ok(document.documentElement)
}

test('parsed project artifacts contain case docs, real PNG and a two-sheet readable XMind; saving includes them', t=>{
  const root=directory(t)
  const store=new GeneratedProjectStore()
  const project=draft(store)
  const built=store.build({projectId:project.projectId,design},'secret-key')
  assert.equal(built.artifacts.length,4)
  const cases=built.artifacts.find(file=>file.path.endsWith('测试用例.md')).content
  assert.match(cases,/home \/ 标题/)
  assert.match(cases,/尚未执行/)
  assert.match(cases,/should/)
  assert.equal(cases.includes('secret-key'),false)
  const saved=store.save({projectId:project.projectId,destination:root,projectName:'saved'})
  assert.equal(fs.readFileSync(path.join(saved.projectPath,spec),'utf8'),source)
  for(const file of built.artifacts)assert.deepEqual(fs.readFileSync(path.join(saved.projectPath,file.path)),artifactBytes(file))
  const png=PNG.sync.read(fs.readFileSync(path.join(saved.projectPath,'docs/项目流程.png')))
  const archive=unzipSync(fs.readFileSync(path.join(saved.projectPath,'docs/业务流程与测试点.xmind')))
  validateXml(archive['content.xml'])
  validateXml(archive['meta.xml'])
  validateXml(archive['META-INF/manifest.xml'])
  assert.equal(png.width,2400)
  assert.ok(png.height>=320)
  const colors=new Set()
  for(let i=0;i<png.data.length;i+=4)colors.add(png.data.readUInt32BE(i))
  assert.ok(colors.size>3)
  assert.deepEqual(JSON.parse(strFromU8(archive['content.json'])).map(sheet=>sheet.title),['操作流程','测试用例'])
  for(const name of ['content.json','content.xml','metadata.json','manifest.json','meta.xml','META-INF/manifest.xml'])assert.ok(archive[name])
  const manifest=JSON.parse(fs.readFileSync(path.join(saved.projectPath,'.ttt-project.json')))
  assert.ok(manifest.files.includes('docs/项目流程.png'))
  assert.equal(manifest.artifacts,undefined,'manifest must not embed binary payloads')
  assert.match(cases,/### 用例说明/)
  assert.match(cases,/定位1 级标题/)
  assert.match(cases,/1 级标题应文本等于「Home」/)
  const flow=built.artifacts.find(file=>file.path.endsWith('项目流程.md')).content
  assert.match(flow,/flowchart LR/)
  assert.match(flow,/页面与用例执行流程/)
  assert.match(flow,/页面连线表示用例关联/)
  assert.equal(flow.includes('Tauri'),false)
  const sheets=JSON.parse(strFromU8(archive['content.json']))
  assert.deepEqual(sheets[0].rootTopic.children.attached.map(node=>node.title),operationSections)
  const testCase=sheets[1].rootTopic.children.attached[0].children.attached[0].children.attached[0]
  assert.deepEqual(testCase.children.attached.map(node=>node.title),['前置条件','测试步骤','预期结果'])
  assert.deepEqual(testCase.children.attached[2].children.attached.map(node=>node.title),['规则来源','规则判定','代码行为','脚本断言','结论（静态审核）','执行状态'])
  assert.match(testCase.notes.plain.content,/should "have.text", "Home"/)
})

test('case narrative preserves target, input, assertion subjects and independent chains without inventing results',()=>{
  const narrative=caseNarrative({title:'用户名可输入并展示',phases:[
    {name:'beforeEach',steps:['visit "/login?redirect=%2Findex"']},
    {name:'test',steps:[],chains:[['get "#pane-0 input[placeholder=\\"请输入登录名或手机号\\"]"','type "test-user"','should "have.value", "test-user"'],['location "pathname"','should "contain", "login"']]},
    {name:'afterEach',steps:['clearCookies']},
  ]})
  assert.match(narrative.before.join(''),/打开页面「\/login\?redirect=%2Findex」/)
  assert.match(narrative.steps.join(''),/占位提示为「请输入登录名或手机号」的输入框/)
  assert.match(narrative.steps.join(''),/输入「test-user」/)
  assert.match(narrative.expected.join(''),/输入值等于「test-user」/)
  assert.match(narrative.expected.join(''),/当前页面路径应包含「login」/)
  assert.equal(narrative.steps.some(step=>step.includes('should')),false)
  assert.equal(narrative.steps.some(step=>step.includes('#pane-0') || step.includes('执行链')),false)
  assert.match(narrative.evidence.join(''),/执行链 1.*#pane-0/)
  assert.deepEqual(narrative.cleanup,['清理可访问的 Cookie'])
  const unknown=caseNarrative({title:'仅点击',phases:[{name:'test',steps:['get "#tab-1"','click']}]})
  assert.match(unknown.steps.join(''),/点击元素（定位：#tab-1）/)
  assert.match(unknown.expected.join(''),/没有显式断言/)
  const separate=caseNarrative({title:'独立链',phases:[{name:'test',steps:[],chains:[['get "form"'],['contains "保存"','click']]}]})
  assert.match(separate.steps[1],/在页面中查找/)
  const callback=caseNarrative({title:'回调',phases:[{name:'test',steps:['then { subject.length eq 1 }']}]})
  assert.match(callback.expected.join(''),/人工核验/)
})

test('flow layout contains every full case step and expected result, escapes XML and grows without ellipses',()=>{
  const sentence='检查完整步骤包含 <&> 和很长的中文描述，不能丢失末尾的预期结果。'.repeat(15)+'唯一末尾标识'
  const model=businessDocumentModel({baseUrl:'https://example.test'},design)
  model.records[0].sequence.push({text:sentence,kind:'action'})
  model.records[0].narrative.expected.push('页面应显示登录结果')
  const diagram={title:'登录项目',business:true,...model}
  const svg=renderFlowSvg(diagram)
  validateXml(Buffer.from(svg))
  assert.match(svg,/唯一末尾标识/)
  assert.match(svg,/&lt;&amp;&gt;/)
  assert.match(svg,/页面应显示登录结果/)
  assert.equal(svg.includes('…'),false)
  assert.equal(svg.includes('代表步骤'),false)
  assert.ok(Number(svg.match(/height="(\d+)"/)[1])>1000)
  assert.match(svg,/被测页面/)
  assert.equal(svg.includes('Cypress 运行时'),false)
})

test('large projects save every numbered flow PNG and link it from Markdown in case order',t=>{
  const store=new GeneratedProjectStore(),project=draft(store)
  const cases=Array.from({length:40},(_,index)=>({...design[0].cases[0],title:`模块${Math.floor(index/20)} / 标题${index}`}))
  const batch=[{path:spec,cases}]
  const model=businessDocumentModel(project,batch)
  const pages=[...businessFlowPages({title:project.projectName,...model})]
  assert.equal(pages.length,2)
  for(const [index,page] of pages.entries()) {
    const titles=[...page.matchAll(/(TC-\d+) · 模块/g)].map(match=>match[1])
    assert.deepEqual(titles,model.records.slice(index*20,index*20+20).map(record=>record.id))
  }
  const built=store.build({projectId:project.projectId,design:batch})
  const saved=store.save({projectId:project.projectId,destination:directory(t),projectName:'paged'})
  const images=built.artifacts.filter(file=>file.mime==='image/png')
  assert.deepEqual(images.map(file=>file.path),['docs/项目流程.png','docs/项目流程-02.png'])
  const markdown=built.artifacts.find(file=>file.path.endsWith('项目流程.md')).content
  assert.deepEqual([...markdown.matchAll(/!\[.*?\]\((.*?)\)/g)].map(match=>match[1]),images.map(file=>path.basename(file.path)))
  for(const image of images) {
    const bytes=fs.readFileSync(path.join(saved.projectPath,image.path))
    assert.deepEqual(bytes,artifactBytes(image))
    assert.ok(bytes.readUInt32BE(16)*bytes.readUInt32BE(20)<=60_000_000)
  }
})

test('one oversized case continues across steps and long lines without dropping the final expected result',()=>{
  const model=businessDocumentModel({},design)
  const record=model.records[0]
  record.sequence=Array.from({length:250},(_,index)=>({text:`步骤标记-${index}`,kind:'action'}))
  record.narrative.expected=['首个预期','甲'.repeat(90000),'末尾预期']
  const pages=[...businessFlowPages({title:'超长用例',...model})]
  assert.ok(pages.length>=3)
  for(const [index,page] of pages.entries()) {
    validateXml(Buffer.from(page))
    assert.ok(Number(page.match(/height="(\d+)"/)[1])*2400<=60_000_000)
    if(index)assert.match(page,/TC-001 · 接上页/)
  }
  const contents=pages.join('')
  assert.deepEqual(contents.match(/步骤标记-\d+/g),record.sequence.map(event=>event.text))
  assert.equal(contents.match(/甲/g).length,90000)
  assert.match(pages.at(-1),/末尾预期/)
})

test('business model links shared pages to independent cases and preserves visit/assertion/hook order',()=>{
  const tests=[{path:spec,cases:[{title:'登录 / 提交',phases:[{name:'beforeEach',steps:['visit "/login"']},{name:'test',steps:['get "button"','click','should "be.visible"','visit "/home"','get "h1"','should "have.text", "首页"']},{name:'afterEach',steps:['clearCookies']}]},{title:'登录 / 必填',phases:[{name:'test',steps:['visit "/login"','get "input"','should "be.empty"']}]}]}]
  const model=businessDocumentModel({baseUrl:'https://example.test'},tests)
  assert.deepEqual(model.pages.map(page=>[page.key,page.cases]),[['https://example.test/login',['TC-001','TC-002']],['https://example.test/home',['TC-001']]])
  assert.deepEqual(model.records[0].sequence.map(event=>event.raw),tests[0].cases[0].phases.flatMap(phase=>phase.steps))
  assert.equal(model.records[0].sequence[3].kind,'assertion')
  assert.match(model.records[0].sequence.at(-1).text,/用例清理/)
  const unknown=businessDocumentModel({},[{path:spec,cases:[{title:'未访问',phases:[{name:'test',steps:['url','should "include", "login"']}]}]}])
  assert.match(unknown.pages[0].title,/页面未明确/,'a URL assertion does not invent an explicit visit')
  const chained=businessDocumentModel({},[{path:spec,cases:[{title:'多页执行链',phases:[{name:'test',steps:[],chains:[['visit "/login"'],['visit "/home"']]}]}]}])
  assert.deepEqual(chained.records[0].pages.map(page=>page.key),['/login','/home'])
})

test('sourced design persists across save/backfill and is discarded on script edits instead of becoming stale',t=>{
  const root=directory(t),store=new GeneratedProjectStore()
  const documentation={operations:{新建:[{text:'点击新建清单，登录后保存',source:'需求第 2 段'}]},pages:[{url:'/',title:'首页',source:'页面标题'}],cases:[{specPath:spec,title:'home / 标题',module:'首页',feature:'展示',priority:'P1',source:'需求第 1 段',description:'校验首页标题',preconditions:['桌面浏览器，未登录'],ruleSource:'需求第 1 段',ruleExpected:'显示 Home',codeBehavior:'脚本检查 h1 文本'}]}
  const project=store.add(JSON.stringify({projectName:'有来源设计',summary:'待评审',documentation,files:[{path:spec,content:source}]}),{baseUrl:'https://example.test'})
  const model=businessDocumentModel(project,design,project.documentation)
  assert.equal(model.testTopics[0].title,'首页')
  assert.equal(model.testTopics[0].children[0].title,'展示')
  assert.equal(model.testTopics[0].children[0].children[0].label,'P1')
  assert.equal(model.pages[0].title,'首页')
  assert.match(model.operations.find(item=>item.title==='新建').children[0].note,/需求第 2 段/)
  const built=store.build({projectId:project.projectId,design})
  const archive=unzipSync(artifactBytes(built.artifacts.find(file=>file.path.endsWith('.xmind'))))
  const sheet=JSON.parse(strFromU8(archive['content.json']))[1]
  const leaf=sheet.rootTopic.children.attached[0].children.attached[0].children.attached[0]
  assert.deepEqual(leaf.labels,['P1'])
  assert.match(strFromU8(archive['content.xml']),/<label>P1<\/label>/)
  assert.match(JSON.stringify(leaf),/规则来源.*需求第 1 段/)
  assert.match(JSON.stringify(leaf),/结论（静态审核）.*待评审/)
  const saved=store.save({projectId:project.projectId,destination:root})
  assert.equal(loadSavedProject(saved.projectPath).documentation.cases[0].description,'校验首页标题')
  fs.appendFileSync(path.join(saved.projectPath,spec),'\n// 改过脚本')
  assert.equal(loadSavedProject(saved.projectPath).documentation,undefined)
  const editable=store.add(JSON.stringify({summary:'编辑',documentation,files:[{path:spec,content:source}]}))
  const edited=store.update({projectId:editable.projectId,files:[{path:spec,content:source+'\n'}]})
  assert.equal(edited.documentation,undefined)
  assert.throws(()=>validateDocumentation({...documentation,cases:[{...documentation.cases[0],specPath:'other.cy.js'}]},project.files),/文档设计/)
  assert.throws(()=>validateDocumentation({...documentation,cases:[{...documentation.cases[0],ruleSource:''}]},project.files),/文档设计/)
  assert.throws(()=>validateDocumentation({operations:{新建:[{text:'无来源'}]}},project.files),/文档设计/)
})

test('Node PNG/XMind renderer preserves Chinese without a Python runtime',()=>{
  const previous=process.env.PYTHONIOENCODING
  const store=new GeneratedProjectStore(),project=draft(store)
  try {
    process.env.PYTHONIOENCODING='gbk'
    const built=store.build({projectId:project.projectId,design},'secret-key')
    assert.equal(built.artifacts.length,4)
    assert.ok(Buffer.from(built.artifacts.find(file=>file.path.endsWith('.png')).content,'base64').subarray(0,8)
      .equals(Buffer.from([137,80,78,71,13,10,26,10])))
  } finally {
    if(previous===undefined)delete process.env.PYTHONIOENCODING
    else process.env.PYTHONIOENCODING=previous
  }
})

test('documents retain chain scope and supported options, and XMind XML escapes forbidden noncharacters',t=>{
  const root=directory(t)
  const store=new GeneratedProjectStore()
  const project=store.add(JSON.stringify({projectName:'链作用域',summary:'fixture',files:[{path:spec,content:source}]}))
  const scoped=[{path:spec,cases:[{title:'两条链\ufffe',phases:[{name:'test',steps:['get "form"','contains "Save" {force: true, timeout: 123 ms}'],chains:[['get "form"'],['contains "Save" {force: true, timeout: 123 ms}']]}]}]}]
  const built=store.build({projectId:project.projectId,design:scoped})
  const markdown=built.artifacts[0].content
  assert.match(markdown,/执行链 1/)
  assert.match(markdown,/执行链 2/)
  assert.match(markdown,/force: true, timeout: 123 ms/)
  assert.equal(markdown.includes('\ufffe'),false)
  const saved=store.save({projectId:project.projectId,destination:root,projectName:'xml'})
  validateXml(unzipSync(fs.readFileSync(path.join(saved.projectPath,'docs/业务流程与测试点.xmind')))['content.xml'])
})

test('edited revisions discard stale artifacts and reject partial or mismatched design data',()=>{
  const store=new GeneratedProjectStore()
  const project=draft(store)
  const built=store.build({projectId:project.projectId,design})
  assert.throws(()=>store.build({projectId:project.projectId,design:[]}),/设计数据/)
  assert.throws(()=>store.build({projectId:project.projectId,design:[{...design[0],path:'cypress/e2e/other.cy.js'}]}),/匹配/)
  const updated=store.update({projectId:project.projectId,files:[{path:spec,content:source.replace("'标题'","'新标题'")}]})
  assert.equal(built.artifacts.length,4)
  assert.deepEqual(updated.artifacts,[])
  assert.throws(()=>store.build({projectId:project.projectId,design}),/不存在/)
})

test('saved project backfill uses a new docs directory, preserves existing docs and refuses stale revisions/symlinks',t=>{
  const root=directory(t)
  const store=new GeneratedProjectStore()
  const project=draft(store)
  const saved=store.save({projectId:project.projectId,destination:root,projectName:'saved'})
  fs.mkdirSync(path.join(saved.projectPath,'docs'))
  fs.writeFileSync(path.join(saved.projectPath,'docs/测试用例.md'),'user document')
  const loaded=loadSavedProject(saved.projectPath)
  const result=buildSavedDocuments({project:saved.projectPath,revision:loaded.revision,design})
  assert.equal(result.artifacts.length,4)
  assert.equal(fs.readFileSync(path.join(saved.projectPath,'docs/测试用例.md'),'utf8'),'user document')
  assert.equal(fs.readFileSync(path.join(saved.projectPath,spec),'utf8'),source)
  fs.appendFileSync(path.join(saved.projectPath,spec),'\n')
  assert.throws(()=>buildSavedDocuments({project:saved.projectPath,revision:loaded.revision,design}),/已变化/)
  const beforeConfig=loadSavedProject(saved.projectPath)
  fs.appendFileSync(path.join(saved.projectPath,'cypress.config.js'),'\n// changed configuration')
  assert.throws(()=>buildSavedDocuments({project:saved.projectPath,revision:beforeConfig.revision,design}),/已变化/)
  fs.rmSync(path.join(saved.projectPath,'docs'),{recursive:true})
  const outside=path.join(root,'outside');fs.mkdirSync(outside);fs.symlinkSync(outside,path.join(saved.projectPath,'docs'))
  const fresh=loadSavedProject(saved.projectPath)
  assert.throws(()=>buildSavedDocuments({project:saved.projectPath,revision:fresh.revision,design}),/符号链接/)
  assert.deepEqual(fs.readdirSync(outside),[])
})
