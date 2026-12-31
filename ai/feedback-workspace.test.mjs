import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { FeedbackRuntime } from './feedback-runtime.mjs'
import { InstalledStyles } from './installed-styles.mjs'
import { sha256 } from './feedback-safety.mjs'
import { fixture, waitJob } from './feedback-test-fixtures.mjs'

function sourceWorkspace(base, sourceRoot) {
  const root=path.join(base,'developer-checkout')
  fs.mkdirSync(path.join(root,'src'),{recursive:true})
  fs.mkdirSync(path.join(root,'core/src'),{recursive:true})
  fs.mkdirSync(path.join(root,'src-tauri/src'),{recursive:true})
  fs.mkdirSync(path.join(root,'.agents/skills/frontend-feedback-fix'),{recursive:true})
  fs.copyFileSync(path.join(sourceRoot,'src/ui.js'),path.join(root,'src/ui.js'))
  fs.copyFileSync(new URL('../.agents/skills/frontend-feedback-fix/SKILL.md',import.meta.url),path.join(root,'.agents/skills/frontend-feedback-fix/SKILL.md'))
  fs.writeFileSync(path.join(root,'package.json'),'{}')
  fs.writeFileSync(path.join(root,'core/Cargo.toml'),'[package]\nname="core"\n')
  fs.writeFileSync(path.join(root,'src-tauri/Cargo.toml'),'[package]\nname="desktop"\n')
  fs.writeFileSync(path.join(root,'src-tauri/src/lib.rs'),'pub fn app() {}\n')
  fs.writeFileSync(path.join(root,'core/src/runner.rs'),'pub fn run() {}\n')
  return root
}

test('installed feedback requires a selected source checkout, applies Rust changes only there, and restores it after restart',async t=>{
  const f=fixture(t)
  const runtime=new FeedbackRuntime({...f.dependencies,sourceReadOnly:true})
  t.after(()=>runtime.close())
  const root=sourceWorkspace(f.base,f.root),original=fs.readFileSync(path.join(root,'core/src/runner.rs'),'utf8')
  const old=await runtime.dispatch('ai_feedback_create',{text:'Fix a label in the installed UI'})
  const oldQueued=await runtime.dispatch('ai_feedback_run',{feedbackIds:[old.id]})
  const oldProposal=await waitJob(runtime,oldQueued.id)
  assert.equal(oldProposal.state,'proposed')
  await assert.rejects(runtime.dispatch('ai_feedback_apply',{repairId:oldProposal.id}),/请选择可信源码项目/)
  await runtime.dispatch('ai_feedback_source_set',{path:root})
  await assert.rejects(runtime.dispatch('ai_feedback_apply',{repairId:oldProposal.id}),/another trusted source root/)
  assert.equal((await runtime.dispatch('ai_feedback_list')).sourceWorkspace,root)
  f.output({summary:'Runner change; run cargo checks and a real local test.',changes:[{path:'core/src/runner.rs',updated:'pub fn run() { println!("reviewed"); }\n'}]})
  await runtime.dispatch('ai_feedback_create',{text:'Add an explicit runner feature'})
  const queued=await runtime.dispatch('ai_feedback_run')
  const proposed=await waitJob(runtime,queued.id)
  assert.equal(proposed.state,'proposed')
  assert.equal(proposed.validation.syntax,'not-run')
  assert.equal(fs.readFileSync(path.join(root,'core/src/runner.rs'),'utf8'),original)
  assert.match(f.sessions.at(-1).prompts[0],/core\/src\/runner\.rs/)
  assert.equal(f.sessions.at(-1).prompts[0].includes(root),false)
  await runtime.dispatch('ai_feedback_apply',{repairId:proposed.id})
  assert.match(fs.readFileSync(path.join(root,'core/src/runner.rs'),'utf8'),/reviewed/)
  assert.equal(fs.readFileSync(path.join(f.root,'src/ui.js'),'utf8'),'export const label = "old"\n')
  const restarted=new FeedbackRuntime({...f.dependencies,sourceReadOnly:true})
  t.after(()=>restarted.close())
  assert.equal((await restarted.dispatch('ai_feedback_list')).sourceWorkspace,root)
  assert.equal((await restarted.dispatch('ai_feedback_list')).repairs.find(item=>item.id===proposed.id).sourceMatchesWorkspace,true)
})

test('workspace selection rejects symlinks, incomplete checkouts, and changes while a repair is active',async t=>{
  const f=fixture(t),busy=new FeedbackRuntime({...f.dependencies,sourceReadOnly:true,isBusy:()=>true})
  t.after(()=>busy.close())
  const root=sourceWorkspace(f.base,f.root)
  await assert.rejects(busy.dispatch('ai_feedback_source_set',{path:root}),/正在进行/)
  const runtime=new FeedbackRuntime({...f.dependencies,sourceReadOnly:true})
  t.after(()=>runtime.close())
  await assert.rejects(runtime.dispatch('ai_feedback_source_set',{path:f.base}))
  const alias=path.join(f.base,'workspace-link')
  fs.symlinkSync(root,alias)
  await assert.rejects(runtime.dispatch('ai_feedback_source_set',{path:alias}),/Symlink/)
})

test('an unavailable persisted source checkout falls back safely and can be cleared',async t=>{
  const f=fixture(t),root=sourceWorkspace(f.base,f.root)
  const selected=new FeedbackRuntime({...f.dependencies,sourceReadOnly:true})
  t.after(()=>selected.close())
  await selected.dispatch('ai_feedback_source_set',{path:root})
  fs.renameSync(root,path.join(f.base,'moved-checkout'))
  const restarted=new FeedbackRuntime({...f.dependencies,sourceReadOnly:true})
  t.after(()=>restarted.close())
  const listing=await restarted.dispatch('ai_feedback_list')
  assert.equal(listing.sourceWorkspace,null)
  assert.match(listing.sourceWorkspaceError,/重新选择/)
  assert.equal(listing.sourceReadOnly,true)
  await restarted.dispatch('ai_feedback_source_set',{path:null})
  assert.equal((await restarted.dispatch('ai_feedback_list')).sourceWorkspaceError,null)
})

test('installed app applies a bundled CSS repair without a source checkout and keeps the source proposal unmodified',async t=>{
  const f=fixture(t),styleFile=path.join(f.root,'src/styles.css')
  const original=':root { --run: #aeb8f0; }\n',updated=':root { --run: #dc6262; }\n'
  fs.writeFileSync(styleFile,original)
  const runtime=new FeedbackRuntime({...f.dependencies,sourceReadOnly:true})
  t.after(()=>runtime.close())
  f.output({summary:'Reviewed accent color.',changes:[{path:'src/styles.css',updated}]})
  await runtime.dispatch('ai_feedback_create',{text:'Set the application accent color to red'})
  const queued=await runtime.dispatch('ai_feedback_run')
  const entry=await waitJob(runtime,queued.id)
  assert.equal(entry.state,'proposed')
  await assert.rejects(runtime.dispatch('ai_feedback_apply',{repairId:entry.id}),/请选择可信源码项目/)
  assert.equal((await runtime.dispatch('ai_feedback_style_apply',{repairId:entry.id})).repairId,entry.id)
  assert.equal((await runtime.dispatch('ai_feedback_style_get')).css,updated)
  assert.equal(fs.readFileSync(styleFile,'utf8'),original)
  assert.equal((await runtime.dispatch('ai_feedback_style_rollback',{repairId:entry.id})).css,'')
})

test('matching bundled CSS can be applied from a selected checkout without unrelated JavaScript changes',async t=>{
  const f=fixture(t),original='body { color: black; }\n',updated='body { color: red; }\n'
  fs.writeFileSync(path.join(f.root,'src/styles.css'),original)
  const runtime=new FeedbackRuntime({...f.dependencies,sourceReadOnly:true})
  t.after(()=>runtime.close())
  const root=sourceWorkspace(f.base,f.root)
  fs.writeFileSync(path.join(root,'src/styles.css'),original)
  await runtime.dispatch('ai_feedback_source_set',{path:root})
  f.output({summary:'Reviewed color and label.',changes:[{path:'src/styles.css',updated},{path:'src/ui.js',updated:'export const label="reviewed"\n'}]})
  await runtime.dispatch('ai_feedback_create',{text:'Change the accent color'})
  const queued=await runtime.dispatch('ai_feedback_run'),entry=await waitJob(runtime,queued.id)
  assert.equal(entry.state,'proposed',entry.error)
  fs.writeFileSync(path.join(root,'src/ui.js'),'export const userEdit=true\n')
  await runtime.dispatch('ai_feedback_source_set',{path:null})
  const listed=(await runtime.dispatch('ai_feedback_list')).repairs.find(item=>item.id===entry.id)
  assert.equal(listed.sourceMatchesWorkspace,false)
  assert.match(listed.sourceApplyReason,/请选择源码项目/)
  assert.equal(listed.styleApplyReason,'')
  assert.equal((await runtime.dispatch('ai_feedback_style_apply',{repairId:entry.id})).css,updated)
  assert.equal(fs.readFileSync(path.join(root,'src/ui.js'),'utf8'),'export const userEdit=true\n')
  assert.equal(fs.readFileSync(path.join(f.root,'src/styles.css'),'utf8'),original)
})

test('installed CSS overlay applies only trusted bundled stylesheet revisions and restores the previous overlay',t=>{
  const f=fixture(t),storage=path.join(f.base,'style-data')
  fs.mkdirSync(storage,{mode:0o700})
  const base=path.join(f.base,'bundled')
  fs.mkdirSync(path.join(base,'src'),{recursive:true})
  const original=':root { --run: #aeb8f0; }\n',updated=':root { --run: #dc6262; }\n'
  fs.writeFileSync(path.join(base,'src/styles.css'),original)
  const styles=new InstalledStyles(storage,base)
  const entry={id:'repair-00000001',state:'proposed',files:[{path:'src/styles.css',original,originalSha256:sha256(original),updated,updatedSha256:sha256(updated)}]}
  assert.deepEqual(styles.apply(entry),{repairId:entry.id,files:['src/styles.css'],css:updated,stale:false})
  assert.equal(fs.readFileSync(path.join(base,'src/styles.css'),'utf8'),original)
  assert.equal(new InstalledStyles(storage,base).get().css,updated)
  assert.equal(styles.rollback(entry.id).css,'')
  entry.state='rolled-back'
  assert.equal(styles.apply(entry).css,updated)
  fs.writeFileSync(path.join(base,'src/styles.css'),':root { --run: #3399cc; }\\n')
  assert.deepEqual(styles.get(),{repairId:entry.id,files:['src/styles.css'],css:'',stale:true})
  assert.deepEqual(styles.rollback(entry.id),{repairId:null,files:[],css:'',stale:false})
  fs.writeFileSync(path.join(base,'src/styles.css'),original)
  const resourceStyle='body {background: url("./background.png");}'
  assert.equal(styles.apply({...entry,files:[{...entry.files[0],updated:resourceStyle,updatedSha256:sha256(resourceStyle)}]}).css,resourceStyle)
})

test('installed CSS over 500 lines retains checksum and current-version checks',async t=>{
  const f=fixture(t),original='/* retained stylesheet */\n'.repeat(600)+'body{color:black}\n',updated=original.replace('color:black','color:red')
  fs.writeFileSync(path.join(f.root,'src/styles.css'),original)
  const runtime=new FeedbackRuntime({...f.dependencies,sourceReadOnly:true})
  t.after(()=>runtime.close())
  f.output({summary:'Change the color while preserving the stylesheet.',changes:[{path:'src/styles.css',updated}]})
  await runtime.dispatch('ai_feedback_create',{text:'Change the color'})
  const queued=await runtime.dispatch('ai_feedback_run'),entry=await waitJob(runtime,queued.id)
  assert.equal(entry.state,'proposed',entry.error)
  runtime.store.state.repairs.find(item=>item.id===entry.id).files[0].updated='body{color:green}'
  await assert.rejects(runtime.dispatch('ai_feedback_style_apply',{repairId:entry.id}),/校验和/)
  runtime.store.state.repairs.find(item=>item.id===entry.id).files[0].updated=updated
  assert.equal((await runtime.dispatch('ai_feedback_style_apply',{repairId:entry.id})).css,updated)
  await runtime.dispatch('ai_feedback_style_rollback',{repairId:entry.id})
  fs.writeFileSync(path.join(f.root,'src/styles.css'),'body{color:blue}')
  const listed=(await runtime.dispatch('ai_feedback_list')).repairs.find(item=>item.id===entry.id)
  assert.match(listed.styleApplyReason,/CSS 与当前安装版本不一致/)
  await assert.rejects(runtime.dispatch('ai_feedback_style_apply',{repairId:entry.id}),/CSS 与当前安装版本不一致/)
})

test('installed style overlay skips CSS rule validation for long styles with imports and URLs',async t=>{
  const f=fixture(t),original='body { color:black }\n',updated='/* unchanged style */\n'.repeat(650)+'@import "./theme.css"; body {background:url("./background.png");color:red}\n'
  fs.writeFileSync(path.join(f.root,'src/styles.css'),original)
  const runtime=new FeedbackRuntime({...f.dependencies,sourceReadOnly:true})
  t.after(()=>runtime.close())
  f.output({summary:'Review the color and assets.',changes:[{path:'src/styles.css',updated}]})
  await runtime.dispatch('ai_feedback_create',{text:'Update the theme'})
  const queued=await runtime.dispatch('ai_feedback_run'),entry=await waitJob(runtime,queued.id)
  assert.equal(entry.state,'proposed',entry.error)
  assert.equal((await runtime.dispatch('ai_feedback_style_apply',{repairId:entry.id})).css,updated)
  assert.equal((await runtime.dispatch('ai_feedback_style_get')).css,updated)
  assert.equal((await runtime.dispatch('ai_feedback_style_rollback',{repairId:entry.id})).css,'')
})
