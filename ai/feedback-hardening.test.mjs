import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { AiController } from './controller.mjs'
import { fixture, proposal, waitJob, originalUI, updatedUI } from './feedback-test-fixtures.mjs'

function environment(t,name,value) {
  const previous=process.env[name];process.env[name]=value
  t.after(()=>{if(previous===undefined)delete process.env[name];else process.env[name]=previous})
}

test('environment-only credentials are masked in feedback/logs and block outbound source/Skill or generated credential changes',async t=>{
  environment(t,'CYPRESS_TAURI_AI_API_KEY','environment-only-private-key')
  const f=fixture(t)
  const item=await f.runtime.dispatch('ai_feedback_create',{text:'Bare environment-only-private-key must not leak'})
  assert.equal(item.text.includes('environment-only-private-key'),false)
  await f.runtime.dispatch('ai_operation_record',{action:'ai_adjust',status:'started',summary:'environment-only-private-key'})
  assert.equal(JSON.stringify(f.runtime.store.state.operations).includes('environment-only-private-key'),false)
  fs.writeFileSync(path.join(f.root,'src/ui.js'),originalUI+'// environment-only-private-key\n')
  const queued=await f.runtime.dispatch('ai_feedback_run',{feedbackIds:[item.id]})
  const result=await waitJob(f.runtime,queued.id)
  assert.equal(result.state,'failed')
  assert.equal(f.calls.length,0,'credential source must not reach session creation or prompts')
  fs.writeFileSync(path.join(f.root,'src/ui.js'),originalUI)
  f.output({summary:'fix',changes:[{path:'src/ui.js',updated:updatedUI+'// environment-only-private-key\n'}]})
  const next=await f.runtime.dispatch('ai_feedback_run',{feedbackIds:[item.id]})
  assert.equal((await waitJob(f.runtime,next.id)).state,'failed')
  assert.equal(JSON.stringify(f.runtime.store.state).includes('environment-only-private-key'),false)
})

test('audit failures cannot turn a persisted proposal/application/rollback into a failed outcome',async t=>{
  const f=fixture(t)
  f.runtime.store.recordOperation=()=>{throw new Error('audit storage unavailable')}
  const result=await proposal(f)
  assert.equal(result.state,'proposed')
  assert.equal((await f.runtime.dispatch('ai_feedback_apply',{repairId:result.id})).state,'applied')
  assert.equal(fs.readFileSync(path.join(f.root,'src/ui.js'),'utf8'),updatedUI)
  assert.equal((await f.runtime.dispatch('ai_feedback_rollback',{repairId:result.id})).state,'rolled-back')
  assert.equal(fs.readFileSync(path.join(f.root,'src/ui.js'),'utf8'),originalUI)
})

test('matching orphan backup files are reusable after an interrupted pre-apply persistence step',async t=>{
  const f=fixture(t);const result=await proposal(f)
  const directory=f.runtime.repair.backupDirectory()
  const original=path.join(directory,`${result.id}-0.original`)
  const applied=path.join(directory,`${result.id}-0.applied`)
  fs.writeFileSync(original,originalUI,{flag:'wx',mode:0o600})
  fs.writeFileSync(applied,'mismatched orphan',{flag:'wx',mode:0o600})
  await assert.rejects(f.runtime.dispatch('ai_feedback_apply',{repairId:result.id}),/checksum/)
  assert.equal(fs.readFileSync(path.join(f.root,'src/ui.js'),'utf8'),originalUI)
  fs.rmSync(applied)
  const entry=await f.runtime.dispatch('ai_feedback_apply',{repairId:result.id})
  assert.equal(entry.state,'applied')
  assert.equal(fs.readFileSync(original,'utf8'),originalUI)
  assert.equal(fs.readFileSync(applied,'utf8'),updatedUI)
})

test('rolling back an older disjoint repair does not clear feedback ownership of a newer applied repair',async t=>{
  const f=fixture(t)
  fs.writeFileSync(path.join(f.root,'src/step-list.js'),originalUI)
  const feedback=await f.runtime.dispatch('ai_feedback_create',{text:'fix two labels'})
  const first=await f.runtime.dispatch('ai_feedback_run',{feedbackIds:[feedback.id]});await waitJob(f.runtime,first.id)
  f.output({summary:'fix step label',changes:[{path:'src/step-list.js',updated:updatedUI}]})
  const second=await f.runtime.dispatch('ai_feedback_run',{feedbackIds:[feedback.id]});await waitJob(f.runtime,second.id)
  await f.runtime.dispatch('ai_feedback_apply',{repairId:first.id})
  await f.runtime.dispatch('ai_feedback_apply',{repairId:second.id})
  await f.runtime.dispatch('ai_feedback_rollback',{repairId:first.id})
  const current=f.runtime.store.list().feedback[0]
  assert.equal(current.state,'resolved')
  assert.equal(current.repairId,second.id)
})

test('waiting proposals from another checkout do not suppress current-root repair generation',async t=>{
  const f=fixture(t)
  const first=await proposal(f)
  f.runtime.repair.rootHash='a'.repeat(64)
  const next=await f.runtime.dispatch('ai_feedback_run')
  assert.equal(next.state,'queued')
  assert.notEqual(next.id,first.id)
  assert.equal((await waitJob(f.runtime,next.id)).state,'proposed')
})

test('production scheduling starts after a successful retry of initial feedback-store failure',async t=>{
  const f=fixture(t)
  const home=path.join(f.base,'retry-home');fs.mkdirSync(home)
  fs.symlinkSync(f.home,path.join(home,'frontend-feedback'))
  const controller=new AiController({home,feedbackRoot:f.root,createSession:f.dependencies.createSession,scheduleFeedback:true})
  t.after(()=>controller.feedback?.close())
  await assert.rejects(controller.dispatch('ai_feedback_list'),/Symlink/)
  fs.unlinkSync(path.join(home,'frontend-feedback'))
  await controller.dispatch('ai_feedback_list')
  assert.ok(controller.feedback.timer)
  assert.equal(controller.feedback.timer.hasRef(),false)
})
