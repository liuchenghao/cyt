import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { composeGenerationSkills, runnerApi, sourceSkillNames } from './generation-skills.mjs'
import { discoverSkills } from './files.mjs'
import { AiController } from './controller.mjs'

const content = "it('标题',()=>{cy.visit('/');cy.get('h1').should('exist')})"
const draft = {projectName:'sources',summary:'待评审',files:[{path:'cypress/e2e/home/title.cy.js',content}]}
function directory(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ttt-source-skills-')))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  return root
}
function model(output=draft) {
  return {prompts:[],messages:[],subscribe(){return()=>{}},async prompt(value){this.prompts.push(value);this.messages.push({role:'assistant',stopReason:'stop'})},
    getLastAssistantText(){return JSON.stringify(typeof output==='function'?output(this.prompts.length):output)},dispose(){},abort(){},setActiveToolsByName(){}}
}
const payload = prompt => JSON.parse(prompt.slice(prompt.indexOf('{')))

test('all 31 nonempty source combinations load exactly their adapters and common review, never post-round QA',t=>{
  const skills=discoverSkills(directory(t)),sources=Object.keys(sourceSkillNames)
  for(let mask=1;mask<32;mask++) {
    const selected=sources.filter((_,i)=>mask & 1<<i)
    const composed=composeGenerationSkills(skills,selected)
    assert.deepEqual(composed.map(skill=>skill.name),['test-case-design',...selected.map(source=>sourceSkillNames[source]),'runner-api','auto-generation','auto-review'])
    assert.equal(new Set(composed.map(skill=>skill.path)).size,composed.length)
  }
  const legacy=skills.find(skill=>skill.name==='code-test-design')
  assert.deepEqual(composeGenerationSkills(skills,['manual'],legacy.path).map(skill=>skill.name),['test-case-design','manu-test-design','runner-api','auto-generation','auto-review'])
  assert.throws(()=>composeGenerationSkills(skills,['manual'],skills.find(skill=>skill.name==='setup-test-qa').path),/轮次后/)
  const override={name:'manu-test-design',path:'/configured/manual/SKILL.md'}
  const custom={name:'custom-review',path:'/configured/custom/SKILL.md'}
  assert.deepEqual(composeGenerationSkills([override,custom,...skills],['manual'],custom.path).map(skill=>skill.path),
    [skills.find(skill=>skill.name==='test-case-design').path,override.path,custom.path,...['runner-api','auto-generation','auto-review'].map(name=>skills.find(skill=>skill.name===name).path)])
})

test('manual-only generation requires no project/probe and discards stale unselected evidence',async t=>{
  const root=directory(t),live=model();let options
  const controller=new AiController({home:root,createSession:async value=>{options=value;return live}})
  const result=await controller.dispatch('ai_project_generate',{id:'manual-only',sources:['manual'],instruction:'覆盖标题',manualText:'访问首页，标题应存在。',
    project:'/does-not-exist',requirementsText:'STALE-DOCUMENT',automationSpecs:['../../STALE-TEST.cy.js'],url:'file:///STALE-PAGE',pageContext:{html:'STALE-PAGE'}})
  assert.equal(options.includeProject,false)
  assert.deepEqual(options.skillPaths.map(value=>path.basename(path.dirname(value))),['test-case-design','manu-test-design','runner-api','auto-generation','auto-review'])
  const prompt=payload(live.prompts[0])
  assert.deepEqual(prompt.runnerApi,runnerApi)
  assert.equal(prompt.runnerApi.commands.find.from,'element')
  assert.deepEqual(prompt.runnerApi.commands.viewport.browsers,['chrome','firefox'])
  assert.equal(prompt.manualText,'访问首页，标题应存在。')
  assert.equal(prompt.requirementsText,'')
  assert.equal(prompt.projectCode,null)
  assert.equal(prompt.page,null)
  assert.deepEqual(prompt.existingAutomationTests,[])
  assert.doesNotMatch(live.prompts[0],/STALE-/)
  assert.equal(result.source,'manual')
  assert.equal(result.sourceProject,'')
  assert.equal(result.outputLayout,'case-per-file')
  assert.deepEqual(result.designSkills,['test-case-design','manu-test-design','runner-api','auto-generation','auto-review'])
  const saved=controller.projects.save({projectId:result.projectId,destination:root})
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(saved.projectPath,'.ttt-project.json'))).designSkills,result.designSkills)
})

test('source validation rejects missing inputs and legacy batch before creating a model session',async t=>{
  const root=directory(t);let started=0
  const controller=new AiController({home:root,createSession:async()=>{started++;return model()}})
  for(const [args,expected] of [
    [{sources:['manual'],manualText:' '},/手动用例描述/],
    [{sources:['manual'],manualText:42},/手动用例描述/],
    [{sources:['manual'],manualText:'x'.repeat(500001)},/手动用例描述/],
    [{sources:[]},/至少选择/],
    [{sources:['unknown']},/未知来源/],
    [{sources:['manual'],manualText:'标题存在',outputLayout:'batch'},/每个用例一个脚本/],
  ]) await assert.rejects(controller.dispatch('ai_project_generate',{id:'invalid',instruction:'',...args}),expected)
  assert.equal(started,0)
})

test('unsupported-only points keep the missing API and expectation without repair or a placeholder script',async t=>{
  const root=directory(t)
  const live=model({unsupportedOnly:true,summary:'某接口返回 201；需要 cy.request'})
  const controller=new AiController({home:root,createSession:async()=>live})
  const args={id:'unsupported',instruction:'验证接口',project:root,sources:['manual'],manualText:'某接口返回 201'}
  for(const command of ['ai_project_generate','ai_generate']) {
    await assert.rejects(controller.dispatch(command,args),/待支持.*201.*cy.request/)
  }
  assert.equal(live.prompts.length,2)
  assert.equal(controller.projects.projects.size,0)
  assert.equal(controller.proposals.proposals.size,0)
  assert.equal(controller.continuations.size,0)
})

test('new single-script generation enforces category and one case, while historical adjustment preserves other cases',async t=>{
  const root=directory(t),spec='cypress/e2e/home/title.cy.js'
  const live=model(n=>({summary:'标题用例',specPath:spec,updated:n===1?content+'\n'+content:content,pageScript:''}))
  const controller=new AiController({home:path.join(root,'settings'),createSession:async()=>live})
  await assert.rejects(controller.dispatch('ai_generate',{id:'bad-path',project:root,sources:['manual'],manualText:'标题存在',instruction:'覆盖标题',spec:'cypress/e2e/title.cy.js'}),/分类用例路径/)
  assert.equal(live.prompts.length,0)
  const result=await controller.dispatch('ai_generate',{id:'single',project:root,sources:['manual'],manualText:'标题存在',instruction:'覆盖标题',spec})
  assert.equal(result.updated,content)
  assert.equal(live.prompts.length,2)
  assert.deepEqual(JSON.parse(live.prompts[0].slice(live.prompts[0].indexOf('{'),live.prompts[0].lastIndexOf('}')+1)).runnerApi,runnerApi)
  assert.match(live.prompts[1],/每个用例一个脚本/)
  controller.proposals.apply({project:root,proposalId:result.proposalId})
  assert.equal(fs.readFileSync(path.join(root,spec),'utf8'),content)
  const history='cypress/e2e/legacy.cy.js',multi=content+'\n'+content
  fs.writeFileSync(path.join(root,history),multi)
  const adjust=model({summary:'保留历史用例',specPath:history,updated:multi,pageScript:''})
  controller.createSession=async()=>adjust
  const updated=await controller.dispatch('ai_adjust',{id:'legacy',project:root,spec:history,sources:['manual'],manualText:'保持原用例',instruction:'审阅现有两条用例',skillPath:null})
  assert.equal(updated.updated,multi)
})
