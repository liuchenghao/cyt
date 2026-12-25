import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GeneratedProjectStore } from './projects.mjs'
import { AiController } from './controller.mjs'
import { validateProjectLayout } from './project-layout.mjs'

const oneCase = name => `describe('登录',()=>{beforeEach(()=>{cy.visit('/login')});it('${name}',()=>{cy.get('h1').should('exist')})})`
const draft = {projectName:'classified-cases',summary:'按功能类别组织',files:[
  {path:'cypress/e2e/login/required-fields.cy.js',content:oneCase('必填校验')},
  {path:'cypress/e2e/login/invalid-password.cy.js',content:oneCase('错误密码')},
  {path:'cypress/e2e/register/required-fields.cy.js',content:oneCase('注册必填')},
]}
const metadata = {outputLayout:'case-per-file',source:'requirements'}
function directory(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ttt-case-layout-')))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  return root
}
function model(text) {
  return {messages:[],prompts:[],subscribe(){return()=>{}},async prompt(value){this.prompts.push(value);this.messages.push({role:'assistant',stopReason:'stop'})},
    getLastAssistantText(){return typeof text==='function'?text(this.prompts.length):JSON.stringify(text)},dispose(){},abort(){},setActiveToolsByName(){}}
}

test('classified layout persists one independently runnable case per file and one directory per category',t=>{
  const root=directory(t),store=new GeneratedProjectStore()
  const project=store.add(JSON.stringify(draft),metadata)
  assert.equal(project.outputLayout,'case-per-file')
  const saved=store.save({projectId:project.projectId,destination:root})
  for(const file of draft.files)assert.equal(fs.readFileSync(path.join(saved.projectPath,file.path),'utf8'),file.content,'hooks and assertions must remain intact')
  assert.deepEqual(fs.readdirSync(path.join(saved.projectPath,'cypress/e2e')).sort(),['login','register'])
  const manifest=JSON.parse(fs.readFileSync(path.join(saved.projectPath,'.ttt-project.json'),'utf8'))
  assert.equal(manifest.outputLayout,'case-per-file')
  assert.ok(fs.readFileSync(path.join(saved.projectPath,'cypress.config.js'),'utf8').includes('cypress/e2e/**/*.cy.'))
})

test('classified layout rejects unclassified/unsafe paths and files with zero, multiple or hidden cases without storing partial drafts',()=>{
  const store=new GeneratedProjectStore()
  for(const filePath of ['cypress/e2e/login.cy.js','cypress/e2e/login/subdir/case.cy.js','cypress/e2e/../case.cy.js','cypress/e2e/con/case.cy.js','cypress/e2e/login/con.cy.js']) {
    assert.throws(()=>store.add(JSON.stringify({...draft,files:[{path:filePath,content:oneCase('case')}]}),metadata),/目录|路径/)
  }
  for(const content of [
    'describe("empty",()=>{})',
    'it("one",()=>{cy.get("h1").should("exist")});it("two",()=>{cy.get("h2").should("exist")})',
    'it.only("one",()=>{cy.get("h1").should("exist")});it.skip("two",()=>{cy.get("h2").should("exist")})',
    'describe.skip("hidden",()=>{it("one",()=>{cy.get("h1").should("exist")})})',
    '// it("fake",()=>{})\nconst hint="it(fake)"',
  ]) {
    assert.throws(()=>store.add(JSON.stringify({...draft,files:[{path:draft.files[0].path,content}]}),metadata),/一条|skip|only/)
  }
  assert.equal(store.projects.size,0)
  const valid=store.add(JSON.stringify({...draft,files:[{path:draft.files[0].path,content:`// it('comment',()=>{})\n${oneCase('真实用例')}` }]}),metadata)
  assert.ok(valid.projectId,'comments must not count as case declarations')
})

test('manual edits and saves cannot silently change the classified layout contract',t=>{
  const root=directory(t),store=new GeneratedProjectStore(),project=store.add(JSON.stringify(draft),metadata)
  const invalid=oneCase('one')+'\nit("two",()=>{cy.get("h2").should("exist")})'
  assert.throws(()=>store.update({projectId:project.projectId,files:[{path:draft.files[0].path,content:invalid}]}),/一条/)
  assert.equal(store.get(project.projectId).files.find(file=>file.path===draft.files[0].path).content,draft.files[0].content)
  const edited=store.update({projectId:project.projectId,files:[{path:draft.files[0].path,content:oneCase('手动调整')}]})
  assert.equal(edited.outputLayout,'case-per-file')
  edited.files.find(file=>file.path===draft.files[0].path).content=invalid
  assert.throws(()=>store.save({projectId:edited.projectId,destination:root}),/一条/)
  assert.equal(fs.existsSync(path.join(root,draft.projectName)),false)
})

test('single-case validation rejects dynamic registration, imports and case aliases',()=>{
  const store=new GeneratedProjectStore()
  for(const content of [
    'for(const value of [1,2]) {it("case",()=>{})}',
    'if(true) it("case",()=>{})',
    'function register(){it("case",()=>{})};register();register()',
    'describe("suite",()=>[1,2].forEach(value=>it("case",()=>{})))',
    'it(`case ${Date.now()}`,()=>{})',
    'const register=it;register("hidden",()=>{});it("visible",()=>{})',
    'import "./another.cy.js";it("visible",()=>{})',
    'require("./another.cy.js");it("visible",()=>{})',
    'new Function("it(1)");it("visible",()=>{})',
  ]) assert.throws(()=>store.add(JSON.stringify({...draft,files:[{path:draft.files[0].path,content}]}),metadata),/不允许|静态/)
  assert.equal(store.projects.size,0)
})

test('exploration count exception retains syntax, category and static case validation',()=>{
  const options={allowMultipleCases:true},filePath='cypress/e2e/login/exploration.cy.js'
  assert.doesNotThrow(()=>validateProjectLayout([{path:filePath,content:oneCase('one')+'\n'+oneCase('two')}],'case-per-file',options))
  assert.throws(()=>validateProjectLayout([{path:filePath,content:oneCase('one')+'\n'+oneCase('two')}],'case-per-file'),/必须只有一条/)
  for(const [path,content,expected] of [
    [filePath,'describe("empty",()=>{})',/至少需要一条/],
    [filePath,'it("broken",()=>{',/JavaScript 语法无效/],
    ['cypress/e2e/exploration.cy.js',oneCase('one'),/分类用例路径无效/],
    [filePath,'it.only("one",()=>{});it("two",()=>{})',/skip\/only/],
    [filePath,'for(const n of [1,2])it("case",()=>{})',/动态注册/],
  ])assert.throws(()=>validateProjectLayout([{path,content}],'case-per-file',options),expected)
})

test('the existing batch mode remains compatible with multiple cases per script',()=>{
  const store=new GeneratedProjectStore()
  const files=[{path:'cypress/e2e/all.cy.js',content:oneCase('one')+'\nit("two",()=>{cy.get("h2").should("exist")})'}]
  assert.ok(store.add(JSON.stringify({...draft,files})).projectId)
  assert.ok(store.add(JSON.stringify({...draft,files}),{outputLayout:'batch'}).projectId)
  assert.throws(()=>store.add(JSON.stringify(draft),{outputLayout:'unknown'}),/输出方式/)
})

test('manual continuation preserves the original classified layout and cannot downgrade it',async t=>{
  const root=directory(t),events=[],live=model(draft)
  live.prompt=async function(value){
    this.prompts.push(value);this.messages.push({role:'user',content:[{type:'text',text:value}]})
    if(this.prompts.length===1)throw new Error('Local interrupted request')
    this.messages.push({role:'assistant',stopReason:'stop'})
  }
  const controller=new AiController({home:root,createSession:async()=>live,emit:value=>events.push(value)})
  t.after(()=>controller.cancel())
  await assert.rejects(controller.dispatch('ai_project_generate',{id:'grouped-original',sources:['requirements'],requirementsText:'登录注册',instruction:'',outputLayout:'case-per-file'}),/Local interrupted/)
  const token=events.find(value=>value.data?.type==='error').data.resumeToken
  assert.ok(token)
  assert.equal(live.prompts.length,1,'no automatic retry')
  const result=await controller.dispatch('ai_project_generate',{id:'grouped-continue',resumeToken:token,outputLayout:'batch'})
  assert.equal(result.outputLayout,'case-per-file')
  assert.match(live.prompts[1],/每个用例一个脚本/)
  assert.match(live.prompts[1],/每类用例一个目录/)
  assert.deepEqual(result.files.filter(file=>file.path.endsWith('.cy.js')),draft.files)
})

test('model finalization retains classified output instructions',async t=>{
  const root=directory(t),live=model(draft)
  live.prompt=async function(value){this.prompts.push(value);this.messages.push({role:'assistant',stopReason:this.prompts.length===1?'toolUse':'stop'})}
  const controller=new AiController({home:root,createSession:async()=>live})
  const result=await controller.dispatch('ai_project_generate',{id:'grouped-finalize',sources:['requirements'],requirementsText:'登录注册',instruction:'',outputLayout:'case-per-file'})
  assert.equal(result.outputLayout,'case-per-file')
  assert.equal(live.prompts.length,2)
  assert.match(live.prompts[1],/每个用例一个脚本/)
  assert.match(live.prompts[1],/每类用例一个目录/)
})

test('generation and its bounded format repair retain classified output instructions',async t=>{
  const root=directory(t),invalid={...draft,files:[{path:'cypress/e2e/all.cy.js',content:oneCase('case')}]}
  const live=model(n=>JSON.stringify(n===1?invalid:draft))
  const controller=new AiController({home:root,createSession:async()=>live})
  const result=await controller.dispatch('ai_project_generate',{id:'classified',sources:['requirements'],requirementsText:'登录和注册校验',instruction:'',outputLayout:'case-per-file'})
  assert.equal(result.outputLayout,'case-per-file')
  assert.equal(live.prompts.length,2)
  for(const prompt of live.prompts){assert.match(prompt,/每个用例一个脚本/);assert.match(prompt,/每类用例一个目录/)}
  assert.deepEqual(result.files.filter(file=>file.path.endsWith('.cy.js')),draft.files)
  assert.equal(fs.existsSync(path.join(root,'cypress')),false,'generation remains review-only')
  await assert.rejects(controller.dispatch('ai_project_generate',{id:'bad-layout',sources:['requirements'],requirementsText:'登录',instruction:'',outputLayout:'invalid'}),/输出方式/)
})
