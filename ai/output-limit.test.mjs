import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { AiController } from './controller.mjs'

const content="describe('页面',()=>{it('标题',()=>{cy.visit('/');cy.get('h1').should('have.text','Home')})})"
const draft={projectName:'页面',summary:'完整标题检查',files:[{path:'cypress/e2e/page/title.cy.js',content}]}
const args={id:'output-budget',sources:['requirements'],requirementsText:'首页显示 Home 标题',instruction:'生成标题检查'}
function directory(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cypress-output-limit-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  return root
}
function fakeSession(responses) {
  let index=0
  return {messages:[],disposed:false,model:{provider:'configured',id:'configured-model',maxTokens:16384},subscribe(){return()=>{}},
    setActiveToolsByName(names){assert.deepEqual(names,[])},abort(){},dispose(){this.disposed=true},
    async prompt(){const response=responses[index++];this.text=response.text;this.messages.push({role:'assistant',stopReason:response.reason,usage:{output:response.reason==='length'?16384:200}})},
    getLastAssistantText(){return this.text}}
}

test('legacy-compatible endpoint receives max_tokens instead of falling back to a tiny server output budget',{timeout:15000},async t=>{
  const root=directory(t)
  const requests=[]
  const server=http.createServer((request,response)=>{
    let body='';request.on('data',data=>body+=data);request.on('end',()=>{
      const input=JSON.parse(body);requests.push(input)
      const full=input.max_tokens>=16384
      const text=full?JSON.stringify(draft):'{"projectName":"页面","summary":"完整标题检查","files":['
      response.writeHead(200,{'content-type':'text/event-stream'})
      response.write(`data: ${JSON.stringify({id:'budget',choices:[{index:0,delta:{role:'assistant',content:text},finish_reason:null}]})}\n\n`)
      response.end(`data: ${JSON.stringify({id:'budget',choices:[{index:0,delta:{},finish_reason:full?'stop':'length'}],usage:{prompt_tokens:300,completion_tokens:full?200:8,total_tokens:full?500:308}})}\n\ndata: [DONE]\n\n`)
    })
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.closeAllConnections();server.close()})
  const controller=new AiController({home:path.join(root,'home'),timeoutMs:10000})
  controller.settings.save({provider:'openai',model:'agnes-compatible',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,apiKey:'local-test-key',maxTokensField:'max_tokens'})
  const result=await controller.dispatch('ai_project_generate',args)
  assert.equal(result.files.find(file=>file.path===draft.files[0].path).content,content)
  assert.equal(requests[0].max_tokens,16384)
})

test('a complete valid project is retained even when the provider labels its final message length',async t=>{
  const root=directory(t);const session=fakeSession([{reason:'length',text:JSON.stringify(draft)}])
  const controller=new AiController({home:root,createSession:async()=>session})
  const result=await controller.dispatch('ai_project_generate',args)
  assert.equal(result.files.find(file=>file.path===draft.files[0].path).content,content)
  assert.equal(session.messages.length,1)
  assert.equal(session.disposed,true)
  assert.match(result.summary,/长度截止/)
})

test('a truncated project gets one bounded format recovery without dropping its assertion',async t=>{
  const root=directory(t);const session=fakeSession([{reason:'length',text:'{"files":['},{reason:'stop',text:JSON.stringify(draft)}]);const events=[]
  const controller=new AiController({home:root,createSession:async()=>session,emit:event=>events.push(event)})
  const result=await controller.dispatch('ai_project_generate',args)
  assert.equal(result.files.find(file=>file.path===draft.files[0].path).content,content)
  assert.equal(session.messages.length,2)
  assert.ok(events.some(event=>event.data.type==='repairing'))
})

test('repeated length cutoff stops after one recovery and retains no partial project',async t=>{
  const root=directory(t);const session=fakeSession([{reason:'length',text:'{"files":['},{reason:'length',text:'{"files":['}])
  const controller=new AiController({home:root,createSession:async()=>session})
  await assert.rejects(controller.dispatch('ai_project_generate',args),/输出达到长度限制.*已尝试一次/)
  assert.equal(session.messages.length,2)
  assert.equal(controller.projects.projects.size,0)
  assert.equal(controller.continuations.size,1,'only a manual continuation checkpoint is retained; no partial project is saved')
  assert.equal(session.disposed,false)
  controller.cancel()
  assert.equal(session.disposed,true)
})

test('single-spec replies may omit original, but a supplied incorrect original remains rejected',async t=>{
  const root=directory(t);const spec='cypress/e2e/page.cy.js';fs.mkdirSync(path.dirname(path.join(root,spec)),{recursive:true});fs.writeFileSync(path.join(root,spec),content)
  const updated=content.replace('Home','Updated')
  let session=fakeSession([{reason:'stop',text:JSON.stringify({summary:'更新标题',specPath:spec,updated,pageScript:''})}])
  const controller=new AiController({home:path.join(root,'private'),createSession:async()=>session})
  const result=await controller.dispatch('ai_adjust',{id:'omitted-original',project:root,spec,instruction:'更新标题',skillPath:null})
  assert.equal(result.original,content)
  assert.equal(result.updated,updated)
  session=fakeSession([{reason:'stop',text:JSON.stringify({summary:'更新标题',specPath:spec,original:'wrong',updated,pageScript:''})}])
  await assert.rejects(controller.dispatch('ai_adjust',{id:'wrong-original',project:root,spec,instruction:'更新标题',skillPath:null}),/原文.*不一致/)
})
