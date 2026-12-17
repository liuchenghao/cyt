import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { FeedbackStore } from './feedback-store.mjs'
import { fixture } from './feedback-test-fixtures.mjs'

test('feedback-store persists deterministic ids, server timestamps and bounded operation metadata across restart', t => {
  const context = fixture(t)
  const now = () => new Date('2026-04-12T10:00:00.000Z')
  const store = new FeedbackStore(context.home, { now })
  const feedback = store.create({ text: 'Button is too small', title: 'Controls', source: 'toolbar' })
  assert.equal(feedback.id, 'feedback-00000001')
  assert.equal(feedback.createdAt, now().toISOString())
  const operation = store.recordOperation({ action: 'ai-adjust', status: 'succeeded', jobId: 'request-1', spec: 'cypress/e2e/example.cy.js', test: 'user selection', source: 'user', instructionSummary: 'Preserve the selected assertion' })
  assert.equal(operation.id, 'operation-00000001')
  const restarted = new FeedbackStore(context.home, { now })
  assert.equal(restarted.list().feedback[0].text, feedback.text)
  assert.equal(restarted.listOperations().operations[0].action, 'ai-adjust')
  assert.equal(restarted.create({ text: 'Another issue' }).id, 'feedback-00000002')
  assert.equal(fs.statSync(restarted.file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(restarted.directory).mode & 0o777, 0o700)
  assert.equal(fs.readdirSync(restarted.directory).some(name => name.endsWith('.tmp')), false)
})

test('feedback-store dynamically masks exact keys, sensitive assignments and Basic/Bearer credentials', t => {
  const context = fixture(t)
  let secret = 'exact-secret'
  const store = new FeedbackStore(context.home, { secret: () => secret })
  store.create({ text: 'exact-secret\npassword=hunter2\nAuthorization: Bearer abc.def\nBasic YWJj\napi_key="generic-key"\nsecret=hidden' })
  store.recordOperation({ action: 'ai-adjust', status: 'completed', instructionSummary: 'exact-secret\npassword=hunter2\nBasic YWJj' })
  let disk = fs.readFileSync(store.file, 'utf8')
  for (const value of ['exact-secret', 'hunter2', 'abc.def', 'YWJj', 'generic-key', 'hidden']) assert.equal(disk.includes(value), false)
  assert.match(store.list().feedback[0].text, /REDACTED/)
  store.create({ text: 'future-key can be configured later' })
  secret = 'future-key'
  assert.equal(store.list().feedback.some(item => item.text.includes(secret)), false)
  store.recordOperation({ action: 'ai-adjust', status: 'pending' })
  disk = fs.readFileSync(store.file, 'utf8')
  assert.equal(disk.includes(secret), false)
  assert.equal(new FeedbackStore(context.home, { secret: () => secret }).listOperations().operations.length, 2)
})

test('feedback-store rejects arbitrary payloads, clocks, specs, DOM and oversized content', t => {
  const { runtime } = fixture(t)
  const store = runtime.store
  assert.throws(() => store.create({ text: 'Issue', createdAt: 'client clock' }), /unsupported/)
  assert.throws(() => store.create({ text: 'x'.repeat(8001) }), /Invalid/)
  assert.throws(() => store.create({ text: { value: 'issue' } }), /Invalid/)
  assert.throws(() => store.recordOperation({ action: 'ai-adjust', status: 'ok' }), /status/)
  assert.throws(() => store.recordOperation({ action: 'ai-adjust', status: 'completed', overrides: { spec: 'whole source' } }), /unsupported/)
  for (const instructionSummary of ['<html>whole DOM</html>', 'describe("case", () => {})', 'cy.get("input")']) assert.throws(() => store.recordOperation({ action: 'ai-adjust', status: 'failed', instructionSummary }), /metadata summaries/)
})

test('feedback-store rejects symlink home, state file and private subdirectories', t => {
  const context = fixture(t)
  const link = path.join(context.base, 'home-link')
  fs.symlinkSync(context.home, link, 'dir')
  assert.throws(() => new FeedbackStore(link), /Symlink/)
  const target = path.join(context.base, 'outside.json')
  fs.writeFileSync(target, '{}')
  fs.symlinkSync(target, context.runtime.store.file)
  assert.throws(() => context.runtime.store.create({ text: 'Issue' }), /Symlink/)
  assert.equal(fs.readFileSync(target, 'utf8'), '{}')
  assert.throws(() => new FeedbackStore(context.home), /Symlink/)
})

test('feedback-store caps unresolved feedback and retains only bounded operations', t => {
  const context = fixture(t)
  const store = context.runtime.store
  // Exercise limits with one transaction rather than 1500 disk writes.
  store.transaction(state => {
    for (let i = 0; i < 500; i++) state.feedback.push({ id: store.next(state, 'feedback'), text: 'issue', title: '', source: '', state: 'pending', createdAt: store.timestamp(), updatedAt: store.timestamp(), repairId: null })
  })
  assert.throws(() => store.create({ text: 'One too many' }), /Pending feedback limit/)
  store.transaction(state => {
    for (let i = 0; i < 1000; i++) state.operations.push({ id: store.next(state, 'operation'), createdAt: store.timestamp(), action: 'user-click', status: 'completed', jobId: '', spec: '', test: '', source: '', instructionSummary: '', summary: '' })
  })
  store.recordOperation({ action: 'ai-adjust', status: 'completed' })
  assert.equal(store.state.operations.length, 1000)
  assert.equal(store.state.operations[0].id, 'operation-00000002')
})
