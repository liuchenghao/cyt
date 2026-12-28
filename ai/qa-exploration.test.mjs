import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AiController } from './controller.mjs'

function setup(t,{blocked=false,invalidRefs=false,engine='rust'}={}) {
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ttt-qa-explore-')))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const spec='cypress/e2e/account/login.cy.js',source="it('登录入口',()=>{cy.visit('/');cy.get('#login').should('contain','登录')})"
  fs.mkdirSync(path.dirname(path.join(root,spec)),{recursive:true});fs.writeFileSync(path.join(root,spec),source)
  const sessions=[],packets=[],prompts=[]
  let controller
  controller=new AiController({home:path.join(root,'private'),emit:packet=>{
    packets.push(packet)
    if(packet.data?.type==='qa_observe') {
      const event=packet.data
      void controller.dispatch('ai_qa_observation',{id:event.id,observationId:event.observationId,probe:event.probe,
        ...(blocked?{error:'未保留被测 WebView'}:{data:{url:'https://example.test/',kind:event.probe.kind,
          elements:[{id:'login',tag:'button',text:'登录',href:null,visible:true}],password:'secret-value'}})})
    }
  },createSession:async options=>{
    sessions.push(options)
    let output
    return {messages:[],subscribe(){return()=>{}},setActiveToolsByName(){},dispose(){},abort(){},
      async prompt(text){
        prompts.push(text)
        if(options.extraTools?.length) {
          if(!blocked)await options.extraTools[0].execute('tool-1',{kind:'element',selector:'#login'},options.signal)
          output={summary:'按钮可见；原失败不能证明账号页面跳转成功',records:[{evidenceId:invalidRefs?'OBS-FAKE':'OBS-1',hypothesis:'入口可能为弹窗按钮',nextCommand:'核验按钮可见性'}],
            testPoints:blocked?[]:[{title:'登录按钮可见',expected:'登录入口按钮可见并显示登录',evidenceIds:['OBS-2'],reason:'补充可观察的入口状态'}]}
        } else if(engine==='cypress'&&!text.includes('"specPath"')) {
          const evidenceId=invalidRefs?'OBS-FAKE':`REPORT-${report.reportId}`
          output={summary:'仅报告显示原断言失败',records:[{evidenceId,hypothesis:'跳转预期需要核验',nextCommand:'补充独立的入口用例'}],
            testPoints:[{title:'登录按钮可见',expected:'登录入口按钮可见',evidenceIds:[evidenceId],reason:'补充入口状态'}]}
        } else {
          const match=text.match(/"specPath":"([^"]+)"/)
          output={summary:'候选新用例，未执行',specPath:match?.[1] || spec,updated:source,pageScript:''}
        }
        this.messages.push({role:'assistant',stopReason:'stop'})
      },getLastAssistantText(){return JSON.stringify(output)}}
  }})
  const report=controller.reports.write({project:root,round:1,deferPostReview:true,summary:{passed:0,failed:1,cancelled:false,
    tests:[{spec,name:'登录入口',status:'failed',error:'文本不是目标地址'}]},evidence:{request:{engine},specs:[{path:spec,content:source}],events:[]}})
  return {root,spec,source,controller,report,sessions,packets,prompts,request:{id:'qa-1',project:root,reportId:report.reportId,specs:[spec]}}
}

test('official Cypress rounds support report-only QA without observing the retained WebView',async t=>{
  const f=setup(t,{engine:'cypress'})
  const result=await f.controller.dispatch('ai_qa_explore',f.request)
  assert.equal(f.sessions[0].extraTools.length,0)
  assert.equal(f.packets.some(packet=>packet.data?.type==='qa_observe'),false)
  assert.match(result.status,/仅报告复盘/)
  assert.equal(result.records[0].id,`REPORT-${f.report.reportId}`)
  assert.match(result.records[0].evidenceRef,/evidence\.json$/)
  assert.equal(result.records[0].observed,null)
  assert.equal(result.replay.verified,false)
  assert.equal(result.testPoints[0].execution,'未执行')
  const invalid=setup(t,{engine:'cypress',invalidRefs:true})
  await assert.rejects(invalid.controller.dispatch('ai_qa_explore',invalid.request),/未取得的证据/)
})

test('setup-test-qa runs actual observation tools, preserves evidence and generates a separate reviewed case without changing the old script',async t=>{
  const f=setup(t)
  const result=await f.controller.dispatch('ai_qa_explore',{...f.request,notes:'观察入口，保留旧预期'})
  assert.equal(result.records.length,2)
  assert.equal(result.records[1].observed.elements[0].tag,'button')
  assert.equal(result.records[0].observed.password,'<REDACTED>')
  assert.equal(result.records[0].observationCommand.kind,'page')
  assert.equal(result.records[1].observationCommand.selector,'#login')
  assert.equal(result.replay.verified,false)
  assert.equal(result.testPoints[0].execution,'未执行')
  assert.equal(result.userNotes.text,'观察入口，保留旧预期')
  assert.equal(f.sessions[0].includeProject,false)
  assert.equal(f.sessions[0].extraTools[0].name,'qa_observe')
  assert.match(f.sessions[0].systemPromptOverride,/setup-test-qa/)
  for(const file of result.files)assert.equal(fs.readFileSync(file.path,'utf8'),file.content)
  assert.doesNotMatch(JSON.stringify(result),/secret-value/)
  const next='cypress/e2e/account/login-visible.cy.js'
  const proposal=await f.controller.dispatch('ai_qa_generate',{id:'qa-new',project:f.root,analysisId:result.analysisId,testPointId:'TP-1',spec:next})
  assert.equal(fs.existsSync(path.join(f.root,next)),false)
  assert.equal(proposal.qa.analysisId,result.analysisId)
  const [explore,generate]=f.prompts.map(prompt=>JSON.parse(prompt.slice(prompt.indexOf('{'),prompt.lastIndexOf('}')+1)))
  assert.deepEqual(explore.skills.map(skill=>skill.name),['test-case-design','case-test-design','setup-test-qa','runner-api'])
  assert.deepEqual(generate.skills.slice(-3).map(skill=>skill.name),['runner-api','auto-generation','auto-review'])
  assert.deepEqual(generate.runnerApi,explore.runnerApi)
  assert.equal(generate.runnerApi.commands.click.from,'element')
  f.controller.proposals.apply({project:f.root,proposalId:proposal.proposalId})
  assert.equal(fs.readFileSync(path.join(f.root,next),'utf8'),f.source)
  assert.equal(fs.readFileSync(path.join(f.root,f.spec),'utf8'),f.source)
  await assert.rejects(f.controller.dispatch('ai_qa_generate',{id:'duplicate',project:f.root,analysisId:result.analysisId,testPointId:'TP-1',spec:next}),/已存在/)
})

test('missing browser evidence stays blocked and fabricated observation references are rejected with partial evidence retained',async t=>{
  const f=setup(t,{blocked:true})
  const result=await f.controller.dispatch('ai_qa_explore',f.request)
  assert.equal(result.records[0].observed,null)
  assert.equal(result.records[0].status,'BLOCKED')
  assert.match(result.records[0].error,/WebView/)
  assert.deepEqual(result.testPoints,[])
  const invalid=setup(t,{invalidRefs:true})
  await assert.rejects(invalid.controller.dispatch('ai_qa_explore',invalid.request),/未取得的证据/)
  const partial=invalid.packets.find(packet=>packet.data?.type==='qa_partial').data.analysis
  assert.ok(partial.records.length)
  assert.deepEqual(partial.testPoints,[])
})

test('QA accepts only owned report IDs and new-case points and keeps subsequent rounds aware of prior exploration',async t=>{
  const f=setup(t)
  await assert.rejects(f.controller.dispatch('ai_qa_explore',{...f.request,reportId:'foreign'}),/原始单轮报告/)
  assert.equal(f.sessions.length,0)
  const first=await f.controller.dispatch('ai_qa_explore',f.request)
  await assert.rejects(f.controller.dispatch('ai_qa_generate',{id:'bad',project:f.root,analysisId:first.analysisId,testPointId:'invented',spec:'cypress/e2e/account/new.cy.js'}),/候选测试点/)
  const second=f.controller.reports.write({project:f.root,round:2,deferPostReview:true,summary:{passed:1,failed:0,cancelled:false,tests:[]},evidence:{specs:[{path:f.spec,content:f.source}],events:[]}})
  await f.controller.dispatch('ai_qa_explore',{...f.request,id:'qa-2',reportId:second.reportId})
  assert.match(f.prompts[f.prompts.length-1],new RegExp(first.analysisId))
  assert.equal(fs.readFileSync(path.join(f.root,f.spec),'utf8'),f.source)
})

test('observation requests reject arbitrary actions and unmatched replies',async t=>{
  const f=setup(t)
  const tool=f.controller.qa.tool({id:'read',project:f.root,observations:[],settings:{},emit:()=>{}})
  for(const kind of ['click','eval','submit','navigate'])await assert.rejects(tool.execute('call',{kind}),/只读观察/)
  await assert.rejects(f.controller.dispatch('ai_qa_observation',{id:'wrong',observationId:'missing',probe:{kind:'page'},data:{}}),/已过期/)
})

test('QA syntax repair receives the failed script and exact error position, and only stores the valid repaired proposal',async t=>{
  const f=setup(t)
  const analysis=await f.controller.dispatch('ai_qa_explore',f.request)
  const spec='cypress/e2e/account/new-case.cy.js'
  const invalid="it('登录入口', () => {\n  cy.get('#login').should('contain', '登录)\n})"
  const prompts=[]
  f.controller.createSession=async()=>({messages:[],subscribe(){return()=>{}},setActiveToolsByName(){},dispose(){},abort(){},
    async prompt(value){prompts.push(value);this.messages.push({role:'assistant',stopReason:'stop'})},
    getLastAssistantText(){return JSON.stringify({summary:'新用例待评审',specPath:spec,updated:prompts.length===1?invalid:f.source,pageScript:''})}})
  const proposal=await f.controller.dispatch('ai_qa_generate',{id:'repair-source',project:f.root,analysisId:analysis.analysisId,testPointId:'TP-1',spec})
  assert.equal(prompts.length,2)
  assert.match(prompts[1],/第 2 行/)
  assert.ok(prompts[1].includes(JSON.stringify(invalid)),'repair must receive the exact failed source as data')
  assert.equal(proposal.updated,f.source)
  assert.equal(f.controller.proposals.proposals.size,1)
  assert.equal(fs.existsSync(path.join(f.root,spec)),false)
})

test('persistent invalid QA output retains both attempts as evidence without saving an executable script or looping',async t=>{
  const f=setup(t)
  const analysis=await f.controller.dispatch('ai_qa_explore',f.request)
  const spec='cypress/e2e/account/invalid-case.cy.js'
  let calls=0
  const invalid="it('case', () => {\n  cy.get('#login').should('be.visible')\n"
  f.controller.createSession=async()=>({messages:[],subscribe(){return()=>{}},setActiveToolsByName(){},dispose(){},abort(){},
    async prompt(){calls++;this.messages.push({role:'assistant',stopReason:'stop'})},
    getLastAssistantText(){return JSON.stringify({summary:'待评审',specPath:spec,updated:invalid,pageScript:''})}})
  await assert.rejects(f.controller.dispatch('ai_qa_generate',{id:'invalid-qa',project:f.root,analysisId:analysis.analysisId,testPointId:'TP-1',spec}),/JavaScript 语法无效.*第 3 行/)
  assert.equal(calls,2)
  assert.equal(f.controller.proposals.proposals.size,0)
  assert.equal(fs.existsSync(path.join(f.root,spec)),false)
  const evidence=f.packets.find(packet=>packet.data?.type==='qa_generation_failed').data
  const file=evidence.files[0],record=JSON.parse(file.content)
  assert.equal(record.attempts.length,2)
  assert.equal(JSON.parse(record.attempts[1].response).updated,invalid)
  assert.equal(record.error.diagnostic.line,3)
  assert.equal(fs.readFileSync(file.path,'utf8'),file.content)
})

test('exploration generation and reviewed application accept multiple static cases, while ordinary generation keeps its single-case rule',async t=>{
  const f=setup(t)
  const analysis=await f.controller.dispatch('ai_qa_explore',f.request)
  const spec='cypress/e2e/account/exploration-cases.cy.js'
  const multiple=f.source+"\nit('入口可见',()=>{cy.visit('/');cy.get('#login').should('be.visible')})"
  const prompts=[]
  f.controller.createSession=async()=>({messages:[],subscribe(){return()=>{}},setActiveToolsByName(){},dispose(){},abort(){},
    async prompt(value){prompts.push(value);this.messages.push({role:'assistant',stopReason:'stop'})},
    getLastAssistantText(){return JSON.stringify({summary:'探索用例草案',specPath:spec,updated:multiple,pageScript:''})}})
  const result=await f.controller.dispatch('ai_qa_generate',{id:'multi-qa',project:f.root,analysisId:analysis.analysisId,testPointId:'TP-1',spec})
  assert.equal(prompts.length,1,'multiple cases must not trigger a repair request')
  assert.match(prompts[0],/允许.*多条/)
  assert.doesNotMatch(prompts[0],/单条 it|每个脚本必须只有一条/)
  assert.equal(fs.existsSync(path.join(f.root,spec)),false)
  f.controller.proposals.apply({project:f.root,proposalId:result.proposalId})
  assert.equal(fs.readFileSync(path.join(f.root,spec),'utf8'),multiple)
  assert.equal(fs.readFileSync(path.join(f.root,f.spec),'utf8'),f.source)
  await assert.rejects(f.controller.dispatch('ai_generate',{id:'normal-multi',project:f.root,spec,instruction:'生成用例',sources:['manual'],manualText:'登录入口测试',allowMultipleCases:true}),/每个用例脚本必须只有一条/)
  assert.equal(fs.readFileSync(path.join(f.root,spec),'utf8'),multiple)

  const report=f.controller.reports.write({project:f.root,round:2,deferPostReview:true,summary:{passed:2,failed:0,cancelled:false,tests:[]},
    evidence:{specs:[{path:spec,content:multiple}],events:[]}})
  f.controller.createSession=async()=>({messages:[],subscribe(){return()=>{}},setActiveToolsByName(){},dispose(){},abort(){},
    async prompt(){this.messages.push({role:'assistant',stopReason:'stop'})},
    getLastAssistantText(){return JSON.stringify({summary:'保留探索用例',records:[],testPoints:[]})}})
  const nextAnalysis=await f.controller.dispatch('ai_qa_explore',{id:'multi-analysis',project:f.root,reportId:report.reportId,specs:[spec]})
  f.controller.createSession=async()=>({messages:[],subscribe(){return()=>{}},setActiveToolsByName(){},dispose(){},abort(){},
    async prompt(value){prompts.push(value);this.messages.push({role:'assistant',stopReason:'stop'})},
    getLastAssistantText(){return JSON.stringify({summary:'保留多条探索用例',specPath:spec,updated:multiple,pageScript:''})}})
  const revision=await f.controller.dispatch('ai_adjust',{id:'multi-revision',project:f.root,spec,instruction:'结合探索评审',reportId:report.reportId,analysisId:nextAnalysis.analysisId,skillPath:null})
  assert.equal(revision.updated,multiple,'QA iteration must retain previously generated multiple cases')
})
