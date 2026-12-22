import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runtimePackages } from '../scripts/prepare-dmg.mjs'
import { FeedbackRuntime } from './feedback-runtime.mjs'
import { fixture, waitJob } from './feedback-test-fixtures.mjs'

test('AI service entrypoint responds when launched through a relocated or symlink path',t=>{
  const f=fixture(t)
  const entry=`${f.base}/relocated-service.mjs`
  fs.symlinkSync(fileURLToPath(new URL('./service.mjs',import.meta.url)),entry)
  const result=spawnSync(process.execPath,[entry],{cwd:f.base,env:{...process.env,CYPRESS_TAURI_AI_HOME:f.home},
    input:JSON.stringify({id:'relocated',command:'ai_settings_get',args:{}})+'\n',encoding:'utf8',timeout:10000})
  assert.equal(result.status,0,result.stderr)
  assert.match(result.stdout,/"id":"relocated","ok":true/,'relocated service must not silently skip runProtocol')
})

// Packaging logic is exercised without modifying the staging area or invoking unreviewed build tools.
test('DMG selects only production dependencies and carries bundled runtime resources',()=>{
  assert.deepEqual(runtimePackages({packages:{'':{},'node_modules/sdk':{},'node_modules/vite':{dev:true},'node_modules/native':{optional:true},'workspace/tool':{}}}),['node_modules/sdk','node_modules/native'])
  const config=JSON.parse(fs.readFileSync(new URL('../src-tauri/tauri.conf.json',import.meta.url),'utf8'))
  assert.equal(config.bundle.active,true)
  assert.deepEqual(config.bundle.targets,['app'])
  assert.equal(config.bundle.resources['../target/app-runtime/'],'runtime/')
  assert.equal(config.bundle.macOS.signingIdentity,'-')
  const pkg=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8'))
  assert.ok(pkg.scripts['build:dmg'].includes('create-dmg.mjs'),'DMG creation must not depend on Finder automation')
  assert.ok(pkg.dependencies.rollup,'static validation dependency must survive production packaging')
})

test('macOS ATS permits only WebView HTTP content without a global network or TLS bypass', () => {
  const config=JSON.parse(fs.readFileSync(new URL('../src-tauri/tauri.conf.json',import.meta.url),'utf8'))
  assert.equal(config.bundle.macOS.infoPlist,'Info.plist')
  const plist=fs.readFileSync(new URL('../src-tauri/Info.plist',import.meta.url),'utf8')
  assert.match(plist,/<key>NSAppTransportSecurity<\/key>/)
  assert.match(plist,/<key>NSAllowsArbitraryLoadsInWebContent<\/key>\s*<true\s*\/>/)
  assert.equal(/<key>(?:NSAllowsArbitraryLoads|NSExceptionDomains|NSExceptionAllowsInsecureHTTPLoads)<\/key>/.test(plist),false)
  const pkg=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8'))
  assert.match(pkg.scripts['test:ats'],/ats-desktop\.mjs/)
})

test('installed app keeps feedback proposals and history but rejects source application and rollback',async t=>{
  const f=fixture(t)
  const runtime=new FeedbackRuntime({...f.dependencies,sourceReadOnly:true})
  t.after(()=>runtime.close())
  const feedback=await runtime.dispatch('ai_feedback_create',{text:'Installed UI label issue'})
  const queued=await runtime.dispatch('ai_feedback_run',{feedbackIds:[feedback.id]})
  const proposed=await waitJob(runtime,queued.id)
  assert.equal(proposed.state,'proposed')
  assert.equal((await runtime.dispatch('ai_feedback_list')).sourceReadOnly,true)
  for(const command of ['ai_feedback_apply','ai_feedback_rollback'])await assert.rejects(runtime.dispatch(command,{repairId:queued.id}),/安装版不能直接修改/)
  assert.equal(runtime.store.getRepair(queued.id).state,'proposed')
  assert.equal(fs.readFileSync(`${f.root}/src/ui.js`,'utf8'),proposed.files[0].original)
  assert.equal((await runtime.dispatch('ai_feedback_history',{kind:'updates',page:1,pageSize:20})).entries[0].state,'proposed')
})
