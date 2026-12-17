import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { FeedbackRuntime } from './feedback-runtime.mjs'
import { fixture, proposal, waitJob, originalUI } from './feedback-test-fixtures.mjs'

const day = (hour, minute = 0, date = 12) => new Date(2026, 3, date, hour, minute, 0)

test('feedback-runtime schedules at local 20:00 only, persists daily claim across restart, and defers busy without consuming feedback', async t => {
  let host = true
  const context = fixture(t, { isBusy: () => host })
  const runtime = context.runtime
  assert.equal(runtime.timer, null)
  assert.deepEqual(runtime.checkDue(day(20)), { state: 'skipped', reason: 'busy' })
  host = false
  assert.equal(runtime.checkDue(day(20)).reason, 'no-pending-feedback')
  assert.equal(runtime.store.state.schedule.lastRunDay, null)
  await runtime.dispatch('ai_feedback_create', { text: 'Fix label' })
  assert.equal(runtime.checkDue(day(19, 59)).reason, 'before-local-20:00')
  runtime.setHostBusy(true)
  assert.equal(runtime.checkDue(day(20)).reason, 'busy')
  assert.equal(runtime.store.state.schedule.lastRunDay, null)
  runtime.setHostBusy(false)
  const entry = runtime.checkDue(day(20))
  assert.equal(entry.state, 'queued')
  assert.equal(entry.trigger, 'daily')
  assert.equal(runtime.checkDue(day(20, 1)).reason, 'already-ran-today')
  assert.equal((await waitJob(runtime, entry.id)).state, 'proposed')
  await runtime.close()
  const restarted = new FeedbackRuntime(context.dependencies)
  t.after(() => restarted.close())
  assert.equal(restarted.checkDue(day(23, 59)).reason, 'already-ran-today')
  assert.equal(restarted.checkDue(day(20, 0, 11)).reason, 'already-ran-today')
  await restarted.dispatch('ai_feedback_create',{text:'A new issue on the next day'})
  const next = restarted.checkDue(day(20, 0, 13))
  assert.equal(next.state, 'queued')
  assert.equal((await waitJob(restarted, next.id)).state, 'proposed')
  assert.equal(restarted.store.state.repairs.length, 2)
})

test('waiting review proposals are not regenerated daily unless a user explicitly selects their feedback',async t=>{
  const f=fixture(t)
  const feedback=await f.runtime.dispatch('ai_feedback_create',{text:'按钮错位'})
  const queued=await f.runtime.dispatch('ai_feedback_run')
  const result=await waitJob(f.runtime,queued.id)
  assert.equal(result.state,'proposed')
  assert.equal(f.runtime.checkDue(new Date(2030,0,1,20,0)).state,'skipped')
  const explicit=await f.runtime.dispatch('ai_feedback_run',{feedbackIds:[feedback.id]})
  assert.equal((await waitJob(f.runtime,explicit.id)).state,'proposed')
})

test('feedback-runtime disabled schedule persists; start is explicit, idempotent and unrefed', async t => {
  const context = fixture(t)
  const runtime = context.runtime
  assert.equal(runtime.timer, null)
  const config = await runtime.dispatch('ai_feedback_config', { enabled: false })
  assert.deepEqual(config, { enabled: false, hour: 20, minute: 0, lastRunDay: null })
  assert.equal(runtime.checkDue(day(20)).reason, 'disabled')
  await assert.rejects(runtime.dispatch('ai_feedback_config', { enabled: true, now: day(20) }), /unsupported/)
  runtime.start()
  const timer = runtime.timer
  runtime.start()
  assert.equal(runtime.timer, timer)
  assert.equal(timer.hasRef(), false)
  await runtime.close()
  assert.equal(runtime.timer, null)
  const restarted = new FeedbackRuntime(context.dependencies)
  t.after(() => restarted.close())
  assert.equal(restarted.checkDue(day(20)).reason, 'disabled')
})

test('feedback-runtime cancellation is inspectable, leaves feedback pending, disposes session and blocks concurrent/manual work', async t => {
  let entered
  const entering = new Promise(resolve => { entered = resolve })
  const context = fixture(t, { prompt: async () => { entered(); await new Promise(() => {}) } })
  const feedback = await context.runtime.dispatch('ai_feedback_create', { text: 'Fix label' })
  const entry = await context.runtime.dispatch('ai_feedback_run', { feedbackIds: [feedback.id] })
  await entering
  assert.equal(context.runtime.store.getRepair(entry.id).state, 'running')
  assert.equal((await context.runtime.dispatch('ai_feedback_run')).reason, 'busy')
  await assert.rejects(context.runtime.dispatch('ai_feedback_apply', { repairId: entry.id }), /busy/)
  const cancelled = await context.runtime.dispatch('ai_feedback_cancel', { repairId: entry.id })
  assert.deepEqual(cancelled.cancelled, [entry.id])
  assert.equal(context.runtime.store.getRepair(entry.id).state, 'cancelled')
  assert.equal((await waitJob(context.runtime, entry.id)).state, 'cancelled')
  assert.equal(context.runtime.store.list().feedback[0].state, 'pending')
  assert.equal(context.sessions[0].disposed, 1)
  assert.equal(context.sessions[0].aborted, 1)
  assert.equal(context.runtime.active.size, 0)
})

test('feedback-runtime handles cancellation during delayed factory without leaking a session or prompting', async t => {
  let finish
  let entered
  const entering = new Promise(resolve => { entered = resolve })
  const context = fixture(t, { create: async (_args, session) => { entered(); await new Promise(resolve => { finish = resolve }); return session } })
  await context.runtime.dispatch('ai_feedback_create', { text: 'Issue' })
  const entry = await context.runtime.dispatch('ai_feedback_run')
  await entering
  await context.runtime.dispatch('ai_feedback_cancel', { repairId: entry.id })
  await waitJob(context.runtime, entry.id)
  finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(context.sessions[0].disposed, 1)
  assert.equal(context.sessions[0].prompts.length, 0)
})

test('feedback-runtime timeout and malformed/model failures remain observable and never consume feedback or sensitive error payloads', async t => {
  const context = fixture(t, { timeoutMs: 15, prompt: async () => new Promise(() => {}) })
  // The production timeout is unrefed; keep this test's event loop alive.
  const keepAlive = setTimeout(() => {}, 1000)
  t.after(() => clearTimeout(keepAlive))
  const timed = await proposal(context)
  assert.equal(timed.state, 'failed')
  assert.match(timed.error, /timed out/)
  assert.equal(context.sessions[0].disposed, 1)
  const malformed = fixture(t)
  malformed.output('{not-json')
  const failed = await proposal(malformed)
  assert.equal(failed.state, 'failed')
  assert.match(failed.error, /valid JSON/)
  assert.equal(malformed.runtime.store.list().feedback[0].state, 'pending')
  const secret = fixture(t, { apiKey: 'exact-secret', create: async () => { throw new Error('exact-secret password=hunter2 <html>full prompt</html>') } })
  const secretFailed = await proposal(secret)
  assert.equal(secretFailed.state, 'failed')
  const disk = fs.readFileSync(secret.runtime.store.file, 'utf8')
  assert.equal(disk.includes('exact-secret'), false)
  assert.equal(disk.includes('hunter2'), false)
  assert.equal(disk.includes('<html>'), false)
})

test('feedback-runtime manual apply and rollback defer host/model busy and reject client-controlled root/time', async t => {
  const context = fixture(t)
  const entry = await proposal(context)
  context.runtime.setHostBusy(true)
  await assert.rejects(context.runtime.dispatch('ai_feedback_apply', { repairId: entry.id }), /busy/)
  context.runtime.setHostBusy(false)
  await context.runtime.dispatch('ai_feedback_apply', { repairId: entry.id })
  context.runtime.setHostBusy(true)
  await assert.rejects(context.runtime.dispatch('ai_feedback_rollback', { repairId: entry.id }), /busy/)
  context.runtime.setHostBusy(false)
  await assert.rejects(context.runtime.dispatch('ai_feedback_apply', { repairId: entry.id, root: '/tmp/other' }), /unsupported/)
  await assert.rejects(context.runtime.dispatch('ai_feedback_run', { now: day(20), summary: 'injected' }), /unsupported/)
  await context.runtime.dispatch('ai_feedback_rollback', { repairId: entry.id })
  assert.equal(fs.readFileSync(path.join(context.root, 'src/ui.js'), 'utf8'), originalUI)
})

test('feedback-runtime recovers interrupted jobs durably without resolving feedback or retrying daily claims', async t => {
  const context = fixture(t)
  const feedback = await context.runtime.dispatch('ai_feedback_create', { text: 'Issue' })
  const entry = context.runtime.store.queue([feedback.id], context.runtime.repair.rootHash, 'daily', '2026-04-12')
  context.runtime.store.updateRepair(entry.id, { state: 'running' })
  await context.runtime.close()
  const restarted = new FeedbackRuntime(context.dependencies)
  t.after(() => restarted.close())
  assert.equal(restarted.store.getRepair(entry.id).state, 'failed')
  assert.match(restarted.store.getRepair(entry.id).error, /restart/)
  assert.equal(restarted.checkDue(day(20)).reason, 'already-ran-today')
  assert.equal(restarted.store.list().feedback[0].state, 'pending')
  const manual = await restarted.dispatch('ai_feedback_run')
  assert.equal((await waitJob(restarted, manual.id)).state, 'proposed')
})

test('feedback-runtime operation commands expose only bounded validated history and default pending selection', async t => {
  const context = fixture(t)
  await context.runtime.dispatch('ai_operation_record', { action: 'ai-adjust', status: 'completed', jobId: 'adjust-1', instructionSummary: 'Improve one test while preserving assertions' })
  const operations = await context.runtime.dispatch('ai_operation_list', { limit: 1 })
  assert.equal(operations.operations[0].action, 'ai-adjust')
  assert.equal(operations.operationsDirectory.startsWith(context.home), true)
  await assert.rejects(context.runtime.dispatch('ai_operation_record', { action: 'ai-adjust', status: 'completed', sourceOverride: 'whole source' }), /unsupported/)
  await assert.rejects(context.runtime.dispatch('ai_feedback_run', { feedbackIds: ['feedback-99999999'] }), /missing/)
  assert.equal((await context.runtime.dispatch('ai_feedback_run')).reason, 'no-pending-feedback')
  const entry = await proposal(context)
  const listing = await context.runtime.dispatch('ai_feedback_list')
  assert.equal(listing.repairs[0].id, entry.id)
  assert.equal(listing.feedback[0].state, 'pending')
  assert.equal(listing.schedule.hour, 20)
})
