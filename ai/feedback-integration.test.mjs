import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { AiController } from './controller.mjs'
import { fixture, updatedUI, originalUI, waitJob } from './feedback-test-fixtures.mjs'

async function generate(controller) {
  const job=await controller.dispatch('ai_feedback_run',{})
  return waitJob(controller.getFeedback(),job.id)
}

test('controller feedback commands persist operations, inspect queued repairs, enforce stored IDs and restore source',async t=>{
  const f=fixture(t)
  const controller=new AiController({home:f.home,feedbackRoot:f.root,createSession:f.dependencies.createSession})
  t.after(()=>controller.feedback?.close())
  await controller.dispatch('ai_operation_record',{action:'ai_adjust',status:'started',spec:'cypress/e2e/home.cy.js',test:'首页 / case',instructionSummary:'调整标题'})
  await controller.dispatch('ai_feedback_create',{text:'按钮标签不对',source:'生成页'})
  const result=await generate(controller)
  assert.equal(result.state,'proposed')
  assert.equal(fs.readFileSync(path.join(f.root,'src/ui.js'),'utf8'),originalUI)
  await assert.rejects(controller.dispatch('ai_feedback_apply',{repairId:result.id,updated:'evil'}),/unsupported/)
  await controller.dispatch('ai_workflow_host_state',{busy:true})
  await assert.rejects(controller.dispatch('ai_feedback_apply',{repairId:result.id}),/busy/)
  await controller.dispatch('ai_workflow_host_state',{busy:false})
  await controller.dispatch('ai_feedback_apply',{repairId:result.id})
  assert.equal(fs.readFileSync(path.join(f.root,'src/ui.js'),'utf8'),updatedUI)
  const restarted=new AiController({home:f.home,feedbackRoot:f.root,createSession:f.dependencies.createSession})
  t.after(()=>restarted.feedback?.close())
  assert.equal((await restarted.dispatch('ai_feedback_list')).feedback[0].state,'resolved')
  assert.ok((await restarted.dispatch('ai_operation_list')).operations.some(item=>item.action==='ai_adjust'&&item.test==='首页 / case'))
  await restarted.dispatch('ai_feedback_rollback',{repairId:result.id})
  assert.equal(fs.readFileSync(path.join(f.root,'src/ui.js'),'utf8'),originalUI)
})

test('actual SDK uses a frontend repair system prompt with no tools, keeps source unchanged until reviewed apply, and records metadata only',{timeout:15000},async t=>{
  const f=fixture(t)
  const requests=[]
  const server=http.createServer((request,response)=>{
    let body='';request.on('data',chunk=>body+=chunk);request.on('end',()=>{
      requests.push(JSON.parse(body))
      const text=JSON.stringify({summary:'修复标题，需人工验证',changes:[{path:'src/ui.js',updated:updatedUI}]})
      response.writeHead(200,{'content-type':'text/event-stream'})
      response.write(`data: ${JSON.stringify({id:'feedback',choices:[{index:0,delta:{role:'assistant',content:text},finish_reason:null}]})}\n\n`)
      response.end(`data: ${JSON.stringify({id:'feedback',choices:[{index:0,delta:{},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`)
    })
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close()})
  const controller=new AiController({home:f.home,feedbackRoot:f.root,timeoutMs:10000})
  t.after(()=>controller.feedback?.close())
  controller.settings.save({provider:'local-feedback',model:'feedback-model',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,apiKey:'local-feedback-key',maxTokensField:'max_tokens'})
  await controller.dispatch('ai_operation_record',{action:'ai_adjust',status:'completed',spec:'cypress/e2e/home.cy.js',test:'首页 / case'})
  await controller.dispatch('ai_feedback_create',{text:'请把旧按钮标题修好 password="multi word password"'})
  const result=await generate(controller)
  assert.equal(result.state,'proposed')
  assert.equal(requests.length,1)
  assert.equal(requests[0].max_tokens,16384)
  assert.ok(!requests[0].tools?.length)
  assert.match(requests[0].messages[0].content,/selected ttt source workspace/)
  assert.match(JSON.stringify(requests[0].messages.find(item=>item.role==='user').content),/ai_adjust/)
  assert.equal(JSON.stringify(requests[0].messages).includes('local-feedback-key'),false)
  assert.equal(JSON.stringify(requests[0].messages).includes('multi word password'),false)
  assert.equal(fs.readFileSync(path.join(f.root,'src/ui.js'),'utf8'),originalUI)
  assert.equal(result.validation.businessRegression,'not-run')
  await controller.dispatch('ai_feedback_apply',{repairId:result.id})
  assert.equal(fs.readFileSync(path.join(f.root,'src/ui.js'),'utf8'),updatedUI)
})

test('invalid private history cannot expose its raw content in a client error',async t=>{
  const f=fixture(t)
  fs.writeFileSync(path.join(f.home,'frontend-feedback/state.json'),'{"secret":"sensitive-source-fragment"BROKEN')
  const controller=new AiController({home:f.home,feedbackRoot:f.root,createSession:f.dependencies.createSession})
  await assert.rejects(controller.dispatch('ai_feedback_list'),error=>!error.message.includes('sensitive-source-fragment')&&/反馈存储/.test(error.message))
})
