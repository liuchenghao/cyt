import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AiController } from './controller.mjs'
import { SettingsStore } from './settings.mjs'

const tick=()=>new Promise(resolve=>setImmediate(resolve))
function fixture(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ttt-ai-deadline-')))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const home=path.join(root,'home'),project=path.join(root,'project')
  fs.mkdirSync(home);fs.mkdirSync(path.join(project,'cypress/e2e'),{recursive:true})
  const skill=path.join(project,'SKILL.md');fs.writeFileSync(skill,'---\nname: deadline-test\ndescription: test\n---\n保留断言。')
  fs.writeFileSync(path.join(home,'settings.json'),JSON.stringify({skillPaths:[skill]}))
  return {home,project,skill,args:{id:'deadline-test',project,skillPath:skill,instruction:'生成标题用例',sources:['requirements'],requirementsText:'标题存在'}}
}
function delayedSession() {
  let listener=()=>{},finish
  return {calls:0,disposed:false,messages:[],setActiveToolsByName(){},subscribe(value){listener=value;return()=>{}},
    prompt(){this.calls++;this.messages.push({role:'user',content:[{type:'text',text:'生成标题'}]});listener({type:'tool_execution_start',toolName:'project_read',args:{path:'src/header.js'}});return new Promise(resolve=>{finish=resolve})},
    finish(){listener({type:'tool_execution_end',toolName:'project_read',args:{path:'src/header.js'}});this.messages=[{role:'assistant',stopReason:'stop'}];finish()},
    getLastAssistantText(){return JSON.stringify({projectName:'deadline-project',summary:'标题',files:[{path:'cypress/e2e/title/title.cy.js',content:'it("title",()=>{cy.get("h1").should("exist")})'}]})},
    abort(){},dispose(){this.disposed=true}}
}

test('generation honors configured timeout beyond the legacy three-minute limit without replay', async t=>{
  const f=fixture(t),session=delayedSession()
  fs.writeFileSync(path.join(f.home,'settings.json'),JSON.stringify({requestTimeoutSeconds:300,skillPaths:[f.skill]}))
  const controller=new AiController({home:f.home,createSession:async()=>session})
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const pending=controller.dispatch('ai_project_generate',f.args)
  let error;void pending.catch(value=>{error=value})
  await tick()
  assert.equal(session.calls,1)
  t.mock.timers.tick(180001);await tick()
  assert.equal(error,undefined,'legacy timeout must not cancel the configured five-minute request')
  session.finish()
  assert.ok((await pending).projectId)
  assert.equal(session.calls,1,'no request replay')
  assert.equal(controller.active.size,0)
})

test('settings validate and persist generation request timeout', t=>{
  const f=fixture(t),settings=new SettingsStore(f.home)
  assert.equal(settings.save({requestTimeoutSeconds:420}).requestTimeoutSeconds,420)
  assert.equal(new SettingsStore(f.home).read().requestTimeoutSeconds,420)
  assert.equal(settings.save({requestTimeoutSeconds:3600}).requestTimeoutSeconds,3600)
  for(const value of [0,29,1.5,'300',Number.MAX_SAFE_INTEGER+1])assert.throws(()=>settings.save({requestTimeoutSeconds:value}),/超时/)
})

test('timeout reports the phase and budget, disposes work and preserves manual retry semantics', async t=>{
  const f=fixture(t),session=delayedSession(),events=[]
  fs.writeFileSync(path.join(f.home,'settings.json'),JSON.stringify({requestTimeoutSeconds:30,skillPaths:[f.skill]}))
  const controller=new AiController({home:f.home,createSession:async()=>session,emit:value=>events.push(value)})
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const pending=controller.dispatch('ai_project_generate',f.args)
  const rejected=assert.rejects(pending,error=>{
    assert.match(error.message,/AI 请求超时/)
    assert.match(error.message,/30 秒/)
    assert.match(error.message,/读取/)
    assert.match(error.message,/不会自动重试/)
    return true
  })
  await tick();t.mock.timers.tick(30001);await rejected
  assert.equal(session.calls,1)
  assert.equal(session.disposed,false,'an idle session is retained only for manual continuation')
  controller.cancel()
  assert.equal(session.disposed,true)
  assert.equal(controller.active.size,0)
  assert.ok(events.some(value=>value.data?.type==='error'&&/超时/.test(value.data.text)))
  assert.equal(fs.existsSync(path.join(f.project,'cypress/e2e/title.cy.js')),false)
})
