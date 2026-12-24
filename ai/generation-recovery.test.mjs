import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { AiController } from './controller.mjs'
import { createPiSession } from './pi-session.mjs'

const tick=()=>new Promise(resolve=>setImmediate(resolve))
const spec='cypress/e2e/title.cy.js'
const original='it("title",()=>{cy.get("h1").should("have.text","Home")})'
const proposal={summary:'保留标题断言',specPath:spec,updated:original,pageScript:''}
const draft={projectName:'title-project',summary:'保留标题断言',files:[{path:'cypress/e2e/title/title.cy.js',content:original}]}
function fixture(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ttt-ai-continue-')))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  fs.mkdirSync(path.join(root,'cypress/e2e'),{recursive:true});fs.writeFileSync(path.join(root,spec),original)
  return {root,home:path.join(root,'home')}
}
function session(output=proposal) {
  let reject,listener=()=>{}
  return {messages:[],calls:[],disposed:false,tools:null,
    subscribe(fn){listener=fn;return()=>{listener=()=>{}}},setActiveToolsByName(names){this.tools=names},
    prompt(text){this.calls.push(text);this.messages.push({role:'user',content:[{type:'text',text}]});if(this.calls.length===1){listener({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'已有标题证据'}});return new Promise((_,fail)=>{reject=fail})}this.messages.push({role:'assistant',stopReason:'stop'});return Promise.resolve()},
    getLastAssistantText(){return JSON.stringify(output)},abort(){reject?.(new Error('aborted'))},dispose(){this.disposed=true;this.abort()}}
}
async function failedJob(t,command='ai_adjust',options={}) {
  const f=fixture(t),events=[],live=session(command==='ai_project_generate'?draft:proposal)
  let creates=0
  const controller=new AiController({home:f.home,timeoutMs:20,createSession:async()=>{creates++;return live},emit:value=>events.push(value),...options})
  t.after(()=>controller.cancel())
  const args={id:'original-job',project:f.root,spec,instruction:'标题必须存在',skillPath:command==='ai_adjust'?null:undefined,...(command==='ai_project_generate'?{sources:['project']}: {})}
  const keepAlive=setTimeout(()=>{},1000)
  try {await assert.rejects(controller.dispatch(command,args),/超时/)}finally{clearTimeout(keepAlive)}
  const token=events.find(value=>value.data?.type==='error')?.data.resumeToken
  return {...f,events,live,controller,args,token,creates:()=>creates}
}

for(const command of ['ai_adjust','ai_generate','ai_project_generate'])test(`${command} manually continues the settled session with tools disabled and original approval boundary`,async t=>{
  const f=await failedJob(t,command)
  assert.ok(f.token)
  assert.equal(f.creates(),1)
  assert.equal(f.live.calls.length,1,'timeout alone never retries')
  assert.equal(f.live.disposed,false)
  const result=await f.controller.dispatch(command,{id:'continuation',resumeToken:f.token})
  assert.ok(result.proposalId || result.projectId)
  assert.equal(f.creates(),1,'continuation reuses the same transcript')
  assert.deepEqual(f.live.tools,[])
  assert.match(f.live.calls[1],/继续原任务/)
  assert.equal(f.live.disposed,true)
  assert.equal(fs.readFileSync(path.join(f.root,spec),'utf8'),original)
  assert.equal(f.controller.active.size,0)
  assert.equal(f.controller.continuations.size,0)
  await assert.rejects(f.controller.dispatch(command,{id:'replay',resumeToken:f.token}),/不存在|过期/)
})

test('continuation is bound to command, model/config and source snapshot; rejected checks do not consume it',async t=>{
  const f=await failedJob(t)
  await assert.rejects(f.controller.dispatch('ai_project_generate',{id:'wrong-kind',resumeToken:f.token}),/不存在/)
  f.controller.settings.save({model:'changed'})
  await assert.rejects(f.controller.dispatch('ai_adjust',{id:'changed-model',resumeToken:f.token}),/配置已改变/)
  assert.equal(f.controller.continuations.size,1)
  f.controller.settings.save({model:''})
  fs.writeFileSync(path.join(f.root,spec),'manual source edit')
  await assert.rejects(f.controller.dispatch('ai_adjust',{id:'changed-source',resumeToken:f.token}),/规格已变化/)
  assert.equal(f.live.calls.length,1)
  fs.writeFileSync(path.join(f.root,spec),original)
  f.controller.settings.save({requestTimeoutSeconds:420})
  assert.ok((await f.controller.dispatch('ai_adjust',{id:'higher-timeout',resumeToken:f.token})).proposalId,'timeout may change without rerouting the original session')
})

test('explicit retry creates a new session; cancel discards checkpoints and prevents late continuation',async t=>{
  const f=await failedJob(t)
  const fresh=session();fresh.prompt=async()=>{fresh.messages.push({role:'assistant',stopReason:'stop'})}
  f.controller.createSession=async()=>fresh
  const result=await f.controller.dispatch('ai_adjust',{...f.args,id:'fresh-retry'})
  assert.ok(result.proposalId)
  assert.equal(fresh.disposed,true)
  f.controller.cancel('original-job')
  assert.equal(f.live.disposed,true)
  await assert.rejects(f.controller.dispatch('ai_adjust',{id:'late',resumeToken:f.token}),/不存在/)
})

test('cancel during timeout abort-settling does not advertise or retain continuation',async t=>{
  const f=fixture(t),events=[],live=session();let finishAbort,aborting
  live.abort=()=>aborting ||= new Promise(resolve=>{finishAbort=resolve})
  const controller=new AiController({home:f.home,timeoutMs:20,createSession:async()=>live,emit:value=>events.push(value)})
  const keepAlive=setTimeout(()=>{},1000)
  const running=controller.dispatch('ai_adjust',{id:'cancel-settle',project:f.root,spec,instruction:'标题存在',skillPath:null})
  const rejected=assert.rejects(running,/取消/)
  try {
    while(!finishAbort)await new Promise(resolve=>setTimeout(resolve,2))
    controller.cancel('cancel-settle');finishAbort()
    await rejected
    assert.equal(controller.continuations.size,0)
    assert.equal(live.disposed,true)
    assert.ok(events.some(value=>value.data.type==='cancelled'&&!value.data.canContinue))
  }finally{clearTimeout(keepAlive);controller.cancel()}
})

test('expired continuation is disposed and cannot replay',async t=>{
  const f=await failedJob(t)
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  t.mock.timers.tick(15*60*1000+1)
  await assert.rejects(f.controller.dispatch('ai_adjust',{id:'expired',resumeToken:f.token}),/不存在|过期/)
  assert.equal(f.controller.continuations.size,0)
  assert.equal(f.live.disposed,true)
})

test('manual continuation stops advertising checkpoints after three attempts',async t=>{
  const f=fixture(t),events=[],live=session()
  live.prompt=async text=>{live.calls.push(text);live.messages.push({role:'user',content:[{type:'text',text}]});throw new Error('Local network failure')}
  const controller=new AiController({home:f.home,createSession:async()=>live,emit:value=>events.push(value)})
  let args={id:'first',project:f.root,spec,instruction:'保留断言',skillPath:null}
  for(let attempt=0;attempt<4;attempt++) {
    await assert.rejects(controller.dispatch('ai_adjust',args),/Local network failure/)
    const last=events.filter(value=>value.data?.type==='error').at(-1).data
    assert.equal(last.canContinue,attempt<3)
    args={id:`continue-${attempt}`,resumeToken:last.resumeToken}
  }
  assert.equal(live.calls.length,4)
  assert.equal(live.disposed,true)
  assert.equal(controller.continuations.size,0)
})

test('retained sessions are capped and oversized transcripts cannot continue',async t=>{
  const f=fixture(t),events=[],sessions=[]
  const controller=new AiController({home:f.home,createSession:async()=>{
    const live=session();live.prompt=async text=>{live.messages.push({role:'user',content:[{type:'text',text}]});throw new Error('Local failure')};sessions.push(live);return live
  },emit:value=>events.push(value)})
  t.after(()=>controller.cancel())
  for(let n=0;n<5;n++)await assert.rejects(controller.dispatch('ai_adjust',{id:`failure-${n}`,project:f.root,spec,instruction:'保留断言',skillPath:null}),/Local failure/)
  assert.equal(controller.continuations.size,4)
  assert.equal(sessions[0].disposed,true)
  const huge=session();huge.prompt=async()=>{huge.messages=[{role:'user',content:[{type:'text',text:'x'.repeat(2*1024*1024)}]}];throw new Error('Large failure')}
  controller.createSession=async()=>huge
  await assert.rejects(controller.dispatch('ai_adjust',{id:'huge',project:f.root,spec,instruction:'保留断言',skillPath:null}),/Large failure/)
  assert.equal(events.filter(value=>value.data?.type==='error').at(-1).data.canContinue,false)
  assert.equal(huge.disposed,true)
  assert.equal(fs.readFileSync(path.join(f.root,spec),'utf8'),original)
})

test('real Pi SDK abort/continue preserves read evidence and makes no background retry',{timeout:10000},async t=>{
  const f=fixture(t),bodies=[],events=[]
  fs.writeFileSync(path.join(f.root,'header.txt'),'READ_EVIDENCE_TITLE_Home')
  const write=(response,delta,reason=null)=>response.write(`data: ${JSON.stringify({id:'local',object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason:reason}]})}\n\n`)
  const server=http.createServer((request,response)=>{
    let body='';request.on('data',value=>body+=value);request.on('end',()=>{
      bodies.push(JSON.parse(body));response.writeHead(200,{'content-type':'text/event-stream'})
      if(bodies.length===1){
        write(response,{role:'assistant',tool_calls:[{index:0,id:'read-header',type:'function',function:{name:'project_read',arguments:'{"path":"header.txt"}'}}]})
        write(response,{},'tool_calls');response.end('data: [DONE]\n\n')
      }else if(bodies.length===2){write(response,{role:'assistant',content:'{"summary":"partial draft"'});/* Remain streaming until the host aborts. */}
      else {write(response,{role:'assistant',content:JSON.stringify(draft)});write(response,{},'stop');response.end('data: [DONE]\n\n')}
    })
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.closeAllConnections();server.close()})
  let creates=0
  const controller=new AiController({home:f.home,timeoutMs:500,createSession:options=>{creates++;return createPiSession(options)},emit:value=>events.push(value)})
  t.after(()=>controller.cancel())
  controller.settings.save({provider:'local-recovery',model:'local-model',baseUrl:`http://127.0.0.1:${server.address().port}/v1`})
  await assert.rejects(controller.dispatch('ai_project_generate',{id:'sdk-original',project:f.root,instruction:'ORIGINAL_REQUIREMENT_TITLE',sources:['project']}),/超时/)
  assert.equal(bodies.length,2)
  const token=events.find(value=>value.data?.type==='error')?.data.resumeToken
  assert.ok(token,'the actual SDK settles and retains a continuation checkpoint')
  await tick()
  assert.equal(bodies.length,2,'there is no automatic retry')
  const result=await controller.dispatch('ai_project_generate',{id:'sdk-continue',resumeToken:token})
  assert.ok(result.projectId)
  assert.equal(creates,1)
  assert.equal(bodies.length,3)
  const continued=JSON.stringify(bodies[2].messages)
  assert.match(continued,/ORIGINAL_REQUIREMENT_TITLE/)
  assert.match(continued,/READ_EVIDENCE_TITLE_Home/)
  assert.match(continued,/partial draft/,'aborted assistant text must be preserved as reference data, not silently dropped by the SDK')
  assert.match(continued,/继续原任务/)
  assert.ok(!bodies[2].tools?.length,'continuation cannot reopen reading or gain tools')
  assert.equal(result.files.find(file=>file.path===draft.files[0].path).content,original)
  assert.equal(fs.readFileSync(path.join(f.root,spec),'utf8'),original)
})
