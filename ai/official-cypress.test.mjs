import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { cypressStatus, installCypress, binaryPath, nodeEnvironment, runNode, nodeArguments } from './cypress-runtime.mjs'

function environment(t,values) {
  for(const [key,value] of Object.entries(values)) {
    const previous=process.env[key]
    if(value===undefined)delete process.env[key];else process.env[key]=value
    t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous})
  }
}
function directory(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ttt-cypress-install-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  return root
}

test('official runner explains missing Cypress binary instead of exposing the generic no-results error', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttt-cypress-missing-'))
  t.after(() => fs.rmSync(root, {recursive:true,force:true}))
  const module = path.join(root, 'node_modules/cypress')
  fs.mkdirSync(module, {recursive:true})
  fs.writeFileSync(path.join(module, 'package.json'), JSON.stringify({name:'cypress',version:'16.3.0',main:'index.cjs'}))
  fs.writeFileSync(path.join(module, 'index.cjs'), `exports.run=async()=>{throw new Error('Could not find Cypress test run results')}`)
  const output = path.join(root, 'result.json')
  const result = spawnSync(process.execPath, ['ai/official-cypress.mjs',output], {
    input:JSON.stringify({project:root,specs:['cypress/e2e/test.cy.js'],browser:'electron',headless:true}),
    encoding:'utf8',env:{...process.env,TTT_CYPRESS_MODULE:module,CYPRESS_CACHE_FOLDER:path.join(root,'empty-cache')},
  })
  assert.equal(result.status,0,result.stderr)
  const reply = JSON.parse(fs.readFileSync(output,'utf8'))
  assert.match(reply.interruption,/Cypress.*未安装|Cypress.*缺失/)
  assert.match(reply.interruption,/安装/)
  assert.equal(reply.summary,undefined)
})

test('Cypress package installation uses the bundled npm CLI and Node environment without modifying the project',async t=>{
  const root=directory(t), project=path.join(root,'project'), cypressHome=path.join(root,'managed')
  fs.mkdirSync(project)
  const original=JSON.stringify({private:true,devDependencies:{cypress:'99.0.0'}})
  fs.writeFileSync(path.join(project,'package.json'),original)
  environment(t,{TTT_CYPRESS_HOME:cypressHome,TTT_CYPRESS_MODULE:undefined,CYPRESS_CACHE_FOLDER:path.join(root,'cache'),CYPRESS_RUN_BINARY:undefined})
  assert.equal(cypressStatus(project).code,'CYPRESS_PACKAGE_MISSING')
  const calls=[]
  const result=await installCypress(project,{execute:async(entry,args,options)=>{
    calls.push({entry,args,options})
    assert.equal(options.env.npm_node_execpath,process.execPath)
    assert.equal(options.env.PATH.split(path.delimiter)[0],path.dirname(process.execPath))
    if(entry.endsWith('npm-cli.js')) {
      assert.ok(args.includes('--ignore-scripts'))
      assert.ok(args.includes('cypress@99.0.0'))
      const module=path.join(args[args.indexOf('--prefix')+1],'node_modules/cypress')
      fs.mkdirSync(module,{recursive:true})
      fs.writeFileSync(path.join(module,'package.json'),JSON.stringify({name:'cypress',version:'99.0.0',bin:{cypress:'bin/cypress.cjs'}}))
      fs.mkdirSync(path.join(module,'bin'))
      fs.writeFileSync(path.join(module,'bin/cypress.cjs'),'')
    } else if(args[0]==='install') {
      const binary=binaryPath('99.0.0',project)
      fs.mkdirSync(path.dirname(binary),{recursive:true});fs.writeFileSync(binary,'test-binary')
    }
  }})
  assert.equal(result.ready,true)
  assert.equal(calls.length,3)
  assert.deepEqual(calls.slice(1).map(call=>call.args),[['install'],['verify']])
  assert.equal(fs.readFileSync(path.join(project,'package.json'),'utf8'),original)
  assert.deepEqual(fs.readdirSync(project),['package.json'])
})

test('binary-only installation skips npm and failed downloads preserve a retryable state',async t=>{
  const root=directory(t), module=path.join(root,'cypress')
  fs.mkdirSync(module)
  fs.writeFileSync(path.join(module,'package.json'),JSON.stringify({name:'cypress',version:'16.3.0',bin:'cli.cjs'}))
  fs.writeFileSync(path.join(module,'cli.cjs'),'')
  environment(t,{TTT_CYPRESS_MODULE:module,CYPRESS_CACHE_FOLDER:path.join(root,'cache'),CYPRESS_RUN_BINARY:undefined})
  assert.equal(cypressStatus(root).code,'CYPRESS_BINARY_MISSING')
  let attempts=0
  for(let i=0;i<2;i++)await assert.rejects(installCypress(root,{execute:async(entry,args)=>{
    attempts++;assert.equal(entry,fs.realpathSync(path.join(module,'cli.cjs')));assert.deepEqual(args,['install']);throw new Error('download failed')
  }}),/download failed/)
  assert.equal(attempts,2)
  assert.equal(cypressStatus(root).ready,false)
  assert.equal(nodeEnvironment().npm_node_execpath,process.execPath)
})

test('existing Cypress startup failures retain the real diagnostic instead of reporting a missing install',t=>{
  const root=directory(t),module=path.join(root,'cypress'),cache=path.join(root,'cache')
  fs.mkdirSync(module)
  fs.writeFileSync(path.join(module,'package.json'),JSON.stringify({name:'cypress',version:'16.3.0',main:'index.cjs'}))
  fs.writeFileSync(path.join(module,'index.cjs'),`exports.run=async()=>{console.error('Browser failed to launch: fixture executable unavailable');throw new Error('Could not find Cypress test run results')}`)
  environment(t,{CYPRESS_CACHE_FOLDER:cache,CYPRESS_RUN_BINARY:undefined})
  const binary=binaryPath('16.3.0',root)
  fs.mkdirSync(path.dirname(binary),{recursive:true});fs.writeFileSync(binary,'fixture')
  const output=path.join(root,'result.json')
  const result=spawnSync(process.execPath,['ai/official-cypress.mjs',output],{
    input:JSON.stringify({project:root,specs:['cypress/e2e/test.cy.js'],browser:'electron',headless:true}),
    encoding:'utf8',env:{...process.env,TTT_CYPRESS_MODULE:module},
  })
  assert.equal(result.status,0,result.stderr)
  const reply=JSON.parse(fs.readFileSync(output,'utf8'))
  assert.match(reply.interruption,/Browser failed to launch/)
  assert.doesNotMatch(reply.interruption,/未安装|组件缺失/)
})

test('Node child runs with the current executable even with no system Node or npm on PATH',async t=>{
  const root=directory(t),entry=path.join(root,'child.cjs'),output=path.join(root,'identity.json')
  fs.writeFileSync(entry,`require('node:fs').writeFileSync(process.argv[2],JSON.stringify({execPath:process.execPath,node:process.env.npm_node_execpath}));console.log('component ready')`)
  let progress=''
  await runNode(entry,[output],{cwd:root,env:{...nodeEnvironment(),PATH:root},onProgress:text=>{progress+=text}})
  assert.deepEqual(JSON.parse(fs.readFileSync(output,'utf8')),{execPath:process.execPath,node:process.execPath})
  assert.match(progress,/component ready/)
})

test('Windows namespace installation entries preserve CLI arguments and cwd through a Node bootstrap',t=>{
  for(const entry of [String.raw`\\?\C:\Program Files\ttt\runtime\node_modules\npm\bin\npm-cli.js`,String.raw`\\?\UNC\server\share\Cypress\bin\cypress`]) {
    const args=nodeArguments(entry,['install'])
    assert.equal(args[0],'--eval')
    assert.equal(args[2],entry)
    assert.deepEqual(args.slice(3),['install'])
  }
  const root=directory(t),entry=path.join(root,'安装入口 with spaces.cjs')
  fs.writeFileSync(entry,`console.log(JSON.stringify({argv:process.argv.slice(1),cwd:process.cwd()}))`)
  const args=nodeArguments(String.raw`\\?\C:\fixture\entry.cjs`,['install','--literal=$value'])
  args[2]=entry
  const result=spawnSync(process.execPath,args,{cwd:root,encoding:'utf8'})
  assert.equal(result.status,0,result.stderr)
  assert.deepEqual(JSON.parse(result.stdout),{argv:[entry,'install','--literal=$value'],cwd:fs.realpathSync.native(root)})
  const require=createRequire(import.meta.url)
  args[2]=path.join(path.dirname(require.resolve('npm/package.json')),'bin/npm-cli.js')
  const npm=spawnSync(process.execPath,[...args.slice(0,3),'--version'],{cwd:root,encoding:'utf8'})
  assert.equal(npm.status,0,npm.stderr)
  assert.equal(npm.stdout.trim(),require('npm/package.json').version)
})

test('stuck Cypress installation times out even if its child ignores termination',async t=>{
  const root=directory(t),entry=path.join(root,'stuck.cjs')
  fs.writeFileSync(entry,`process.on('SIGTERM',()=>{});setInterval(()=>{},1000)`)
  await assert.rejects(runNode(entry,[],{cwd:root,timeout:500}),/安装超时/)
})
