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
  assert.equal(png.width,1800)
  assert.ok(png.height>=320)
  const colors=new Set()
  for(let i=0;i<png.data.length;i+=4)colors.add(png.data.readUInt32BE(i))
  assert.ok(colors.size>3)
  assert.deepEqual(JSON.parse(strFromU8(archive['content.json'])).map(sheet=>sheet.title),['操作流程','测试用例'])
  for(const name of ['content.json','content.xml','metadata.json','manifest.json','meta.xml','META-INF/manifest.xml'])assert.ok(archive[name])
  const manifest=JSON.parse(fs.readFileSync(path.join(saved.projectPath,'.ttt-project.json')))
  assert.ok(manifest.files.includes('docs/项目流程.png'))
  assert.equal(manifest.artifacts,undefined,'manifest must not embed binary payloads')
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
