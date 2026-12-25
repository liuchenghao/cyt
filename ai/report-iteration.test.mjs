import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AiController } from './controller.mjs'

function setup(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ttt-iteration-')))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const spec='cypress/e2e/login/entry.cy.js',source="it('登录入口',()=>{cy.visit('/');cy.get('#login').should('have.attr','href','https://passport.example.test')})"
  fs.mkdirSync(path.dirname(path.join(root,spec)),{recursive:true});fs.writeFileSync(path.join(root,spec),source)
  const prompts=[],sessions=[]
  let output={summary:'保留原预期，增加可见性检查；失败待归类',specPath:spec,updated:source.replace("cy.get('#login').should","cy.get('#login').should('be.visible').should"),pageScript:''}
  const controller=new AiController({home:path.join(root,'private'),createSession:async options=>{
    sessions.push(options)
    return {messages:[],subscribe(){return()=>{}},async prompt(text){prompts.push(text);this.messages.push({role:'assistant',stopReason:'stop'})},
      getLastAssistantText(){return JSON.stringify(output)},setActiveToolsByName(){},dispose(){},abort(){}}
  }})
  const report=controller.reports.write({project:root,round:1,deferPostReview:true,
    summary:{passed:0,failed:1,cancelled:false,tests:[{spec,name:'登录入口',status:'failed',error:'登录文本不是目标链接'}]},
    evidence:{specs:[{path:spec,content:source}],events:[{phase:'command',status:'failed',spec,test:'登录入口',command:'should "have.attr", "href", "https://passport.example.test"',detail:'href missing'}]}})
  return {root,spec,source,prompts,sessions,controller,report,request:{id:'iteration',project:root,spec,test:'登录入口',instruction:'根据报告和探索记录迭代',reportId:report.reportId,skillPath:null},setOutput:value=>{output={...output,...value}}}
}

test('report iteration uses registered original evidence and selected snapshot, preserving failed expectations and unknown exploration',async t=>{
  const f=setup(t)
  const result=await f.controller.dispatch('ai_adjust',{...f.request,explorationNotes:'实际点击登录打开弹窗；尚未验证持久化状态',reportContext:{tests:[{status:'passed',error:'FORGED'}]}})
  const data=JSON.parse(f.prompts[0].slice(f.prompts[0].indexOf('{'),f.prompts[0].lastIndexOf('}')+1))
  assert.equal(data.original,f.source)
  assert.deepEqual(data.runnerApi.assertions.element['have.attr'],[1,2])
  assert.equal(data.reportContext.tests[0].status,'failed')
  assert.equal(data.reportContext.events[0].detail,'href missing')
  assert.equal(data.reportContext.finalStates[0].verdict,'UNVERIFIED')
  assert.equal(data.reportContext.exploration.status,'未执行')
  assert.equal(data.reportContext.explorationNotes.verification,'UNVERIFIED')
  assert.match(data.reportContext.explorationNotes.text,/实际点击/)
  assert.doesNotMatch(f.prompts[0],/FORGED/)
  assert.match(f.prompts[0],/禁止通过改成错误的实际值/)
  assert.deepEqual(data.skills.map(skill=>skill.name),['test-case-design','case-test-design','setup-test-qa','runner-api','auto-generation','auto-review'])
  assert.equal(f.sessions[0].includeProject,false)
  assert.equal(result.iteration.reportId,f.report.reportId)
  assert.equal(fs.readFileSync(path.join(f.root,f.spec),'utf8'),f.source)
  assert.throws(()=>f.controller.proposals.apply({project:f.root,proposalId:result.proposalId}),/不会写入源文件/)
})

test('iteration rejects stale versions, modified or foreign evidence and missing snapshots before starting the model',async t=>{
  const f=setup(t)
  await assert.rejects(f.controller.dispatch('ai_adjust',{...f.request,sourceOverride:'changed'}),/当前版本不同/)
  await assert.rejects(f.controller.dispatch('ai_adjust',{...f.request,reportId:'missing'}),/不存在或已过期/)
  const missing=f.controller.reports.write({project:f.root,summary:{passed:0,failed:0,cancelled:false,tests:[]}})
  await assert.rejects(f.controller.dispatch('ai_adjust',{...f.request,reportId:missing.reportId}),/源码快照/)
  const other=path.join(f.root,'other');fs.mkdirSync(other)
  await assert.rejects(f.controller.dispatch('ai_adjust',{...f.request,project:other}),/当前项目/)
  fs.appendFileSync(path.join(f.report.directory,'evidence.json'),' ')
  await assert.rejects(f.controller.dispatch('ai_adjust',f.request),/证据已改变/)
  assert.equal(f.sessions.length,0)
})

test('report iteration rejects product/page repairs and multiple cases in a categorized script',async t=>{
  const f=setup(t)
  f.setOutput({pageScript:'document.body.textContent="fixed"'})
  await assert.rejects(f.controller.dispatch('ai_adjust',f.request),/页面调整脚本/)
  f.setOutput({pageScript:'',updated:f.source+'\n'+f.source})
  await assert.rejects(f.controller.dispatch('ai_adjust',{...f.request,id:'two-cases'}),/每个用例脚本/)
  assert.equal(fs.readFileSync(path.join(f.root,f.spec),'utf8'),f.source)
})
