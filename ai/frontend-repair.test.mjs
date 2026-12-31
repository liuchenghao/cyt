import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { FeedbackRuntime } from './feedback-runtime.mjs'
import { captureSources, parseChanges, guardImports } from './frontend-validation.mjs'
import { fixture, proposal, waitJob, originalUI, updatedUI } from './feedback-test-fixtures.mjs'

const source = context => path.join(context.root, 'src/ui.js')

test('feedback can capture the current application sources including runner files over 500 lines', () => {
  const root = fs.realpathSync.native(new URL('../', import.meta.url))
  const snapshots = captureSources(root)
  assert.ok(snapshots.find(file => file.path === 'src/runner.js'))
  assert.ok(snapshots.find(file => file.path === 'src-tauri/src/lib.rs'))
})

test('CSS repair skips style validation and accepts long CSS with imports and URLs for reviewed apply and rollback',async t=>{
  const context=fixture(t)
  const file=path.join(context.root,'src/styles.css'),original='body {color:black}\n'
  fs.writeFileSync(file,original)
  const updated='/* retained stylesheet */\n'.repeat(650)+'@import "./theme.css";\nbody {background:url("./background.png"); color: red}\n'
  context.output({summary:'Review the style change in the application.',changes:[{path:'src/styles.css',updated}]})
  const entry=await proposal(context)
  assert.equal(entry.state,'proposed',entry.error)
  assert.equal(entry.validation.syntax,'not-run')
  assert.match(entry.validation.details,/CSS.*not validated/i)
  await context.runtime.dispatch('ai_feedback_apply',{repairId:entry.id})
  assert.equal(fs.readFileSync(file,'utf8'),updated)
  await context.runtime.dispatch('ai_feedback_rollback',{repairId:entry.id})
  assert.equal(fs.readFileSync(file,'utf8'),original)
})

test('CSS repair permits clearing a stylesheet without executing JavaScript validation',async t=>{
  const context=fixture(t),file=path.join(context.root,'src/styles.css')
  fs.writeFileSync(file,'body {color:red}\n')
  context.output({summary:'Clear the stylesheet after review.',changes:[{path:'src/styles.css',updated:''}]})
  const entry=await proposal(context)
  assert.equal(entry.state,'proposed',entry.error)
  await context.runtime.dispatch('ai_feedback_apply',{repairId:entry.id})
  assert.equal(fs.readFileSync(file,'utf8'),'')
  await context.runtime.dispatch('ai_feedback_rollback',{repairId:entry.id})
  assert.equal(fs.readFileSync(file,'utf8'),'body {color:red}\n')
})

test('a repair preserves and applies existing source files longer than 500 lines', async t => {
  const context = fixture(t)
  const current = originalUI + '// retained user code\n'.repeat(600)
  const updated = updatedUI + '// retained user code\n'.repeat(600)
  fs.writeFileSync(source(context), current)
  context.output({summary:'Fix the label while preserving existing code.',changes:[{path:'src/ui.js',updated}]})
  const entry = await proposal(context)
  assert.equal(entry.state, 'proposed', entry.error)
  await context.runtime.dispatch('ai_feedback_apply', {repairId:entry.id})
  assert.equal(fs.readFileSync(source(context), 'utf8'), updated)
  await context.runtime.dispatch('ai_feedback_rollback', {repairId:entry.id})
  assert.equal(fs.readFileSync(source(context), 'utf8'), current)
})

test('frontend-repair proposes from CURRENT edits with tools off, isolated syntax-only checks, and applies/rolls back across restart', async t => {
  const context = fixture(t)
  const current = originalUI + 'export const userEdit = true\n'
  fs.writeFileSync(source(context), current)
  context.output({ summary: 'Fix the visible label. Verify text manually.', changes: [{ path: 'src/ui.js', updated: updatedUI + 'export const userEdit = true\n' }] })
  const entry = await proposal(context)
  assert.equal(entry.state, 'proposed')
  assert.equal(entry.files[0].original, current)
  assert.equal(entry.validation.syntax, 'passed')
  assert.equal(entry.validation.build, 'not-run')
  assert.equal(entry.validation.businessRegression, 'not-run')
  assert.equal(context.calls[0].includeProject, false)
  assert.match(context.calls[0].systemPromptOverride, /selected ttt source workspace/)
  assert.deepEqual(context.sessions[0].tools, [])
  assert.equal(context.sessions[0].agent.beforeToolCall().block, true)
  assert.equal(context.sessions[0].disposed, 1)
  assert.match(context.sessions[0].prompts[0], /frontend-feedback-fix/)
  assert.match(context.sessions[0].prompts[0], /userEdit/)
  assert.equal(fs.readFileSync(source(context), 'utf8'), current)
  assert.equal(context.runtime.store.list().feedback[0].state, 'pending')
  assert.equal(context.events.some(event => 'text' in event.data || 'files' in event.data), false)
  await context.runtime.close()
  const restarted = new FeedbackRuntime(context.dependencies)
  t.after(() => restarted.close())
  const applied = await restarted.dispatch('ai_feedback_apply', { repairId: entry.id })
  assert.equal(applied.state, 'applied')
  assert.equal(fs.readFileSync(source(context), 'utf8'), entry.files[0].updated)
  assert.equal(restarted.store.list().feedback[0].state, 'resolved')
  const backupDirectory = path.join(restarted.store.directory, 'backups')
  for (const file of fs.readdirSync(backupDirectory)) assert.equal(fs.statSync(path.join(backupDirectory, file)).mode & 0o777, 0o600)
  const rolled = await restarted.dispatch('ai_feedback_rollback', { repairId: entry.id })
  assert.equal(rolled.state, 'rolled-back')
  assert.equal(fs.readFileSync(source(context), 'utf8'), current)
  assert.equal(restarted.store.list().feedback[0].state, 'pending')
  assert.equal(fs.readdirSync(backupDirectory).length, 2)
})

test('rolled-back repairs can be reapplied across restart using the same backups and still reject intervening edits', async t => {
  const context = fixture(t)
  const entry = await proposal(context)
  await context.runtime.dispatch('ai_feedback_apply', {repairId:entry.id})
  await context.runtime.dispatch('ai_feedback_rollback', {repairId:entry.id})
  const backups = context.runtime.store.getRepair(entry.id).backups
  await context.runtime.close()
  const restarted = new FeedbackRuntime(context.dependencies)
  t.after(()=>restarted.close())
  for (let round=0; round<2; round++) {
    assert.equal((await restarted.dispatch('ai_feedback_apply', {repairId:entry.id})).state, 'applied')
    assert.equal(fs.readFileSync(source(context),'utf8'), updatedUI)
    assert.equal(restarted.store.list().feedback[0].state, 'resolved')
    assert.deepEqual(restarted.store.getRepair(entry.id).backups, backups)
    assert.equal((await restarted.dispatch('ai_feedback_rollback', {repairId:entry.id})).state, 'rolled-back')
    assert.equal(fs.readFileSync(source(context),'utf8'), originalUI)
    assert.equal(restarted.store.list().feedback[0].state, 'pending')
  }
  fs.writeFileSync(source(context),'export const userEdit="keep"\n')
  await assert.rejects(restarted.dispatch('ai_feedback_apply', {repairId:entry.id}), /Stale/)
  assert.equal(restarted.store.getRepair(entry.id).state, 'rolled-back')
  assert.match(fs.readFileSync(source(context),'utf8'), /keep/)
  assert.equal(fs.readdirSync(path.join(restarted.store.directory,'backups')).length, 2)
})

test('stale source identifies changed files before application and regenerates from current edits without overwriting them', async t => {
  const context = fixture(t)
  const entry = await proposal(context)
  await context.runtime.dispatch('ai_feedback_apply', {repairId:entry.id})
  await context.runtime.dispatch('ai_feedback_rollback', {repairId:entry.id})
  const current = originalUI+'export const laterEdit=true\n'
  fs.writeFileSync(source(context),current)
  const listing = await context.runtime.dispatch('ai_feedback_list')
  const stale = listing.repairs.find(item=>item.id===entry.id)
  assert.deepEqual(stale.sourceChangedFiles,['src/ui.js'])
  assert.match(stale.sourceApplyReason,/src\/ui\.js/)
  assert.equal(stale.canRegenerate,true)
  await assert.rejects(context.runtime.dispatch('ai_feedback_apply',{repairId:entry.id}),/Stale frontend source.*src\/ui\.js/)
  assert.equal(fs.readFileSync(source(context),'utf8'),current)
  context.output({summary:'Preserve the latest edit and fix the label.',changes:[{path:'src/ui.js',updated:updatedUI+'export const laterEdit=true\n'}]})
  const queued = await context.runtime.dispatch('ai_feedback_run',{feedbackIds:entry.feedbackIds})
  const regenerated = await waitJob(context.runtime,queued.id)
  assert.equal(regenerated.state,'proposed',regenerated.error)
  assert.notEqual(regenerated.id,entry.id)
  assert.equal(regenerated.files[0].original,current)
  assert.equal(fs.readFileSync(source(context),'utf8'),current,'regeneration must not apply its proposal')
  await context.runtime.dispatch('ai_feedback_apply',{repairId:regenerated.id})
  assert.equal(fs.readFileSync(source(context),'utf8'),updatedUI+'export const laterEdit=true\n')
  assert.equal(context.runtime.store.getRepair(entry.id).state,'rolled-back')
})

test('feedback repair receives package guidance as data without changing tools or source', async t => {
  const context = fixture(t)
  const read = context.settings.read
  context.settings.read = () => ({ ...read(), configPrompts: {system:['PACKAGE_SYSTEM'],feedback:['PACKAGE_FEEDBACK'],generation:['NOT_FOR_FEEDBACK']},configRunnerRules:['STATIC_RULE'] })
  const entry = await proposal(context)
  assert.equal(entry.state, 'proposed')
  const task = JSON.parse(context.sessions[0].prompts[0])
  assert.deepEqual(task.configuration, {system:['PACKAGE_SYSTEM'],prompt:['PACKAGE_FEEDBACK'],runnerRules:['STATIC_RULE']})
  assert.equal(context.calls[0].systemPromptOverride.includes('PACKAGE_SYSTEM'), false)
  assert.deepEqual(context.sessions[0].tools, [])
  assert.equal(context.sessions[0].agent.beforeToolCall().block, true)
  assert.equal(fs.readFileSync(source(context), 'utf8'), originalUI)
})

test('frontend-repair denies non-whitelist paths, model original echoes and client apply injection', async t => {
  const context = fixture(t)
  const snapshots = captureSources(context.root)
  for (const relative of ['src/api.js', 'src/settings.js', 'src/certificate-switch.js', 'src/tests/a.test.js', 'src-tauri/src/ai.rs', 'src-tauri/src/bridge.rs', 'core/src/cdp.rs', 'core/src/spec.rs', 'ai/controller.mjs', 'src-tauri/src/main.rs', 'package.json', '../src/ui.js', 'src/../src/ui.js', '/src/ui.js', '.agents/skills/frontend-feedback-fix/SKILL.md']) {
    assert.throws(() => parseChanges(JSON.stringify({ summary: 'Fix', changes: [{ path: relative, updated: updatedUI }] }), snapshots), /Denied/)
  }
  assert.throws(() => parseChanges(JSON.stringify({ summary: 'Fix', changes: [{ path: 'src/ui.js', updated: updatedUI, original: originalUI }] }), snapshots), /unsupported/)
  const entry = await proposal(context)
  await assert.rejects(context.runtime.dispatch('ai_feedback_apply', { repairId: entry.id, updated: 'injected', commands: ['touch /tmp/bad'] }), /unsupported/)
  assert.equal(fs.readFileSync(source(context), 'utf8'), originalUI)
})

test('frontend-repair rejects symlink paths, stale application and stale rollback without overwriting user edits', async t => {
  const context = fixture(t)
  const entry = await proposal(context)
  fs.writeFileSync(source(context), 'export const userEdit = "keep"\n')
  await assert.rejects(context.runtime.dispatch('ai_feedback_apply', { repairId: entry.id }), /Stale/)
  assert.match(fs.readFileSync(source(context), 'utf8'), /keep/)
  fs.writeFileSync(source(context), originalUI)
  await context.runtime.dispatch('ai_feedback_apply', { repairId: entry.id })
  fs.writeFileSync(source(context), 'export const afterApplyEdit = "keep"\n')
  await assert.rejects(context.runtime.dispatch('ai_feedback_rollback', { repairId: entry.id }), /Stale/)
  const outside = path.join(context.base, 'outside.js')
  fs.writeFileSync(outside, updatedUI)
  fs.rmSync(source(context))
  fs.symlinkSync(outside, source(context))
  await assert.rejects(context.runtime.dispatch('ai_feedback_rollback', { repairId: entry.id }), /Symlink/)
  assert.equal(fs.readFileSync(outside, 'utf8'), updatedUI)
  assert.throws(() => captureSources(context.root), /Symlink/)
})

test('frontend-repair rejects symlink source directory, dangling file and oversized snapshots', t => {
  const context = fixture(t)
  fs.writeFileSync(source(context), 'x\n'.repeat(501))
  assert.equal(captureSources(context.root)[0].original, 'x\n'.repeat(501))
  fs.writeFileSync(source(context), 'x'.repeat(128 * 1024 + 1))
  assert.throws(() => captureSources(context.root), /limit/)
  fs.rmSync(source(context))
  fs.symlinkSync(path.join(context.base, 'missing.js'), source(context))
  assert.throws(() => captureSources(context.root), /Symlink/)
  fs.rmSync(path.join(context.root, 'src'), { recursive: true })
  fs.symlinkSync(context.base, path.join(context.root, 'src'), 'dir')
  assert.throws(() => captureSources(context.root), /Symlink/)
})

test('frontend-repair syntax failures are persisted and generated JavaScript is never executed', async t => {
  const context = fixture(t)
  context.output({ summary: 'Broken', changes: [{ path: 'src/ui.js', updated: 'export const = broken' }] })
  const failed = await proposal(context)
  assert.equal(failed.state, 'failed')
  assert.equal(failed.validation.syntax, 'failed')
  assert.equal(context.runtime.store.list().feedback[0].state, 'pending')
  assert.equal(context.sessions[0].disposed, 1)
  context.output({ summary: 'Syntax check only', changes: [{ path: 'src/ui.js', updated: 'throw new Error("must never execute during validation")\n' }] })
  const queued = await context.runtime.dispatch('ai_feedback_run')
  assert.equal((await waitJob(context.runtime, queued.id)).state, 'proposed')
  assert.equal(fs.readFileSync(source(context), 'utf8'), originalUI)
})

test('frontend-repair static import guards reject dynamic/unsafe/out-of-scope imports and permit trusted static imports', t => {
  const context = fixture(t)
  const snapshots = captureSources(context.root)
  for (const updated of [
    'import("/etc/passwd")', 'import /* hidden */ ("./ui.js")', 'import.meta.url',
    'import x from "node:fs"', 'import x from "../ai/settings.mjs"',
    'import "https://example.com/script.js"', 'import "./api.js"',
    'const x = `${import /* a */ ("/tmp/a.js")}`', 'eval("bad")',
    'new Function("bad")', 'require("fs")',
    'const r = /"/; import("/etc/passwd"); const r2 = /"/',
    'export { label } from "/tmp/host.js"',
    'const x = `${import // comment\n("./ui.js")}`',
  ]) assert.throws(() => guardImports({ path: 'src/ui.js', original: originalUI, updated }, snapshots), /import|Unsafe|scope|loading/i)
  guardImports({ path: 'src/main.js', original: 'import { call } from "./api.js"\n', updated: 'import { call } from "./api.js"\nimport { label } from "./ui.js"\n' }, snapshots)
  assert.doesNotThrow(() => guardImports({ path: 'src/styles.css', original: 'body {}', updated: '@import "./theme.css"; body {background:url("./background.png")}' }, snapshots))
})

test('frontend-repair all-file preflight, checksum and backup checks refuse partial changes', async t => {
  const context = fixture(t)
  fs.writeFileSync(path.join(context.root, 'src/main.js'), 'export const main = 1\n')
  context.output({ summary: 'Two labels', changes: [{ path: 'src/ui.js', updated: updatedUI }, { path: 'src/main.js', updated: 'export const main = 2\n' }] })
  const entry = await proposal(context)
  fs.writeFileSync(path.join(context.root, 'src/main.js'), 'export const user = true\n')
  await assert.rejects(context.runtime.dispatch('ai_feedback_apply', { repairId: entry.id }), /Stale/)
  assert.equal(fs.readFileSync(source(context), 'utf8'), originalUI)
  fs.writeFileSync(path.join(context.root, 'src/main.js'), 'export const main = 1\n')
  context.runtime.store.state.repairs[0].files[0].updatedSha256 = '0'.repeat(64)
  await assert.rejects(context.runtime.dispatch('ai_feedback_apply', { repairId: entry.id }), /checksum/)
  context.runtime.store.state.repairs[0].files[0].updatedSha256 = entry.files[0].updatedSha256
  await context.runtime.dispatch('ai_feedback_apply', { repairId: entry.id })
  const applied = context.runtime.store.getRepair(entry.id)
  fs.writeFileSync(path.join(context.runtime.store.directory, 'backups', applied.backups[0].original), 'corrupt')
  await assert.rejects(context.runtime.dispatch('ai_feedback_rollback', { repairId: entry.id }), /checksum/)
  assert.equal(fs.readFileSync(source(context), 'utf8'), updatedUI)
})

test('frontend-repair recovers partial apply failures but never overwrites intervening edits', async t => {
  const context = fixture(t)
  fs.writeFileSync(path.join(context.root, 'src/main.js'), 'export const main = 1\n')
  context.output({ summary: 'Two labels', changes: [{ path: 'src/ui.js', updated: updatedUI }, { path: 'src/main.js', updated: 'export const main = 2\n' }] })
  const entry = await proposal(context)
  const engine = context.runtime.repair
  const replace = engine.replace.bind(engine)
  engine.replace = (file, hash, content) => {
    if (file.path === 'src/main.js') throw new Error('Simulated disk failure')
    return replace(file, hash, content)
  }
  await assert.rejects(context.runtime.dispatch('ai_feedback_apply', { repairId: entry.id }), /Simulated/)
  assert.equal(fs.readFileSync(source(context), 'utf8'), originalUI)
  assert.equal(context.runtime.store.getRepair(entry.id).state, 'proposed')
  engine.replace = (file, hash, content) => {
    if (file.path === 'src/main.js') { fs.writeFileSync(source(context), 'export const intervening = "keep"\n'); throw new Error('Simulated intervening edit') }
    return replace(file, hash, content)
  }
  await assert.rejects(context.runtime.dispatch('ai_feedback_apply', { repairId: entry.id }), /Simulated/)
  assert.match(fs.readFileSync(source(context), 'utf8'), /intervening/)
  assert.equal(context.runtime.store.getRepair(entry.id).state, 'recovery-required')
})
