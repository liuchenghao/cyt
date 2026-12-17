import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { FeedbackRuntime } from './feedback-runtime.mjs'
import { fixture, proposal, originalUI, updatedUI } from './feedback-test-fixtures.mjs'

// These cases exercise exclusively temporary source roots and private homes.
test('frontend-repair-recovery rolls back an interrupted all-file apply across a runtime restart', async t => {
  const context = fixture(t)
  const main = path.join(context.root, 'src/main.js')
  fs.writeFileSync(main, 'export const main = 1\n')
  context.output({ summary: 'Two labels', changes: [{ path: 'src/ui.js', updated: updatedUI }, { path: 'src/main.js', updated: 'export const main = 2\n' }] })
  const entry = await proposal(context)
  const backups = context.runtime.repair.createBackups(entry)
  context.runtime.store.updateRepair(entry.id, { state: 'applying', backups })
  fs.writeFileSync(path.join(context.root, 'src/ui.js'), updatedUI)
  await context.runtime.close()
  const restarted = new FeedbackRuntime(context.dependencies)
  t.after(() => restarted.close())
  assert.equal(restarted.store.getRepair(entry.id).state, 'recovery-required')
  const restored = await restarted.dispatch('ai_feedback_rollback', { repairId: entry.id })
  assert.equal(restored.state, 'rolled-back')
  assert.equal(fs.readFileSync(path.join(context.root, 'src/ui.js'), 'utf8'), originalUI)
  assert.equal(fs.readFileSync(main, 'utf8'), 'export const main = 1\n')
  assert.equal(restarted.store.list().feedback[0].state, 'pending')
})

test('frontend-repair-recovery rejects conflicting pre-existing exclusive backups and symlink backup directories', async t => {
  const context = fixture(t)
  const entry = await proposal(context)
  const directory = context.runtime.repair.backupDirectory()
  const backup = path.join(directory, `${entry.id}-0.original`)
  fs.writeFileSync(backup, 'exclusive evidence')
  await assert.rejects(context.runtime.dispatch('ai_feedback_apply', { repairId: entry.id }), /checksum mismatch/)
  assert.equal(fs.readFileSync(backup, 'utf8'), 'exclusive evidence')
  assert.equal(fs.readFileSync(path.join(context.root, 'src/ui.js'), 'utf8'), originalUI)
  fs.rmSync(directory, { recursive: true })
  const outside = path.join(context.base, 'outside-backups')
  fs.mkdirSync(outside)
  fs.symlinkSync(outside, directory, 'dir')
  await assert.rejects(context.runtime.dispatch('ai_feedback_apply', { repairId: entry.id }), /Symlink/)
  assert.deepEqual(fs.readdirSync(outside), [])
})

test('frontend-repair-recovery rejects stored repairs belonging to another trusted root', async t => {
  const context = fixture(t)
  const entry = await proposal(context)
  const otherRoot = path.join(context.base, 'other-source')
  fs.mkdirSync(path.join(otherRoot, 'src'), { recursive: true })
  fs.writeFileSync(path.join(otherRoot, 'src/ui.js'), originalUI)
  await context.runtime.close()
  const restarted = new FeedbackRuntime({ ...context.dependencies, root: otherRoot })
  t.after(() => restarted.close())
  await assert.rejects(restarted.dispatch('ai_feedback_apply', { repairId: entry.id }), /another trusted source/)
  assert.equal(fs.readFileSync(path.join(otherRoot, 'src/ui.js'), 'utf8'), originalUI)
})
