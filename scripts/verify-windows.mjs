import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { projectRoot, runtimeDirectory } from './runtime-resources.mjs'

if(process.platform!=='win32')throw new Error('Windows smoke validation must run on Windows with WebView2 installed')
const binary=path.join(projectRoot,'target/x86_64-pc-windows-msvc/release/ttt.exe')
assert.equal(fs.readFileSync(binary).subarray(0,2).toString(),'MZ','build must produce a real Windows PE executable')
const port=net.createServer()
await new Promise((resolve,reject)=>{port.once('error',reject);port.listen(14721,'127.0.0.1',resolve)})
await new Promise(resolve=>port.close(resolve))
const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'ttt-windows-smoke-'))
const installation=path.join(temporary,'relocated')
fs.mkdirSync(installation)
fs.copyFileSync(binary,path.join(installation,'ttt.exe'))
fs.cpSync(runtimeDirectory,path.join(installation,'runtime'),{recursive:true})
const project=path.join(temporary,'project 中文'),spec='cypress/e2e/windows.cy.js'
fs.mkdirSync(path.join(project,'cypress/e2e'),{recursive:true})
let requests=0
const server=http.createServer((request,response)=>{
  if(request.method==='GET') {
    response.writeHead(200,{'content-type':request.url==='/api/title'?'application/json':'text/html'})
    return response.end(request.url==='/api/title'?'{"name":"Network"}':'<!doctype html><h1>Loading</h1><input type="password" value="private-password"><script>fetch("/api/title").then(r=>r.json()).then(data=>document.querySelector("h1").textContent=data.name)</script>')
  }
  request.resume();request.on('end',()=>{
    requests++
    response.writeHead(200,{'content-type':'text/event-stream'})
    const content=JSON.stringify({projectName:'Windows smoke',summary:'Local mock SDK validation',files:[{path:'cypress/e2e/generated.cy.js',content:"describe('generated',()=>{it('title',()=>{cy.visit('/');cy.get('h1').should('have.text','Network')})})"}]})
    const chunk=(delta,finish_reason)=>`data: ${JSON.stringify({id:'windows-smoke',object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})}\n\n`
    response.end(chunk({role:'assistant',content},null)+chunk({},'stop')+'data: [DONE]\n\n')
  })
})
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
const url=`http://127.0.0.1:${server.address().port}`
fs.writeFileSync(path.join(project,'cypress.config.js'),`export default {e2e:{baseUrl:'${url}'}}`)
const original=`describe('Windows WebView2',()=>{${['First','Second'].map(name=>`it('${name}',()=>{cy.intercept('GET','**/api/title',{statusCode:200,body:{name:'${name}'}}).as('title');cy.visit('/');cy.get('h1').should('have.text','${name}');cy.wait('@title')})`).join(';')}})`
fs.writeFileSync(path.join(project,spec),original)
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
let child,output=''
async function call(command,args={}) {
  const response=await fetch('http://127.0.0.1:14721/call',{method:'POST',headers:{origin:'http://localhost:14720','content-type':'application/json'},body:JSON.stringify({command,args}),signal:AbortSignal.timeout(90000)})
  const value=await response.json();if(!value.ok)throw new Error(value.error);return value.data
}
try {
  const environment={...process.env,USERPROFILE:temporary,TTT_AI_HOME:path.join(temporary,'ai'),PATH:path.join(process.env.SystemRoot,'System32'),PYTHONIOENCODING:'gbk'}
  for(const key of ['TTT_NODE','TTT_PYTHON','CYPRESS_TAURI_NODE','CYPRESS_TAURI_PYTHON','NODE_PATH','NODE_OPTIONS','PYTHONPATH','PYTHONHOME'])delete environment[key]
  // Do not provide console pipes to the GUI parent; Pi must create its own stdio.
  child=spawn(path.join(installation,'ttt.exe'),[],{cwd:temporary,env:environment,windowsHide:true,stdio:['ignore','ignore','ignore']})
  child.on('error',error=>output+=error.message)
  let ready=false
  for(let n=0;n<150;n++){if(child.exitCode!==null)break;try{await call('app_info');ready=true;break}catch{await delay(100)}}
  assert.equal(ready,true,output)
  const powershell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe')
  const owner=execFileSync(powershell,['-NoProfile','-NonInteractive','-Command','Get-NetTCPConnection -LocalPort 14721 -State Listen | Select-Object -ExpandProperty OwningProcess'],{encoding:'utf8',windowsHide:true}).trim()
  assert.equal(owner,String(child.pid),'never change another app\'s settings')
  assert.equal((await call('ai_settings_get')).hasApiKey,false)
  await call('ai_feedback_config',{enabled:false})
  const example=await call('example_path')
  const exampleRelative=path.relative(fs.realpathSync.native(temporary),fs.realpathSync.native(example))
  assert.ok(!path.isAbsolute(exampleRelative)&&exampleRelative!=='..'&&!exampleRelative.startsWith(`..${path.sep}`))
  assert.ok((await call('open_project',{path:example})).specs.length)
  const probe=await call('probe_page_url',{url});assert.match(probe.html,/Network/);assert.equal(JSON.stringify(probe).includes('private-password'),false)
  const opened=await call('open_project',{path:project})
  assert.ok(opened.root.startsWith('\\\\?\\'),'run with the canonical Windows extended path returned to the UI')
  const summary=await call('run_specs',{request:{project:opened.root,specs:[spec],browser:'webview://tauri',headless:true,keepOpen:false}})
  assert.equal(summary.passed,2,JSON.stringify(summary));assert.equal(summary.failed,0,JSON.stringify(summary));assert.ok(summary.report?.files.length===2)
  assert.equal(fs.readFileSync(path.join(project,spec),'utf8'),original)
  await call('ai_settings_save',{settings:{provider:'windows-smoke',model:'mock-model',baseUrl:url+'/v1',apiKey:'windows-local-test-key'}})
  const generated=await call('ai_project_generate',{request:{id:'windows-generation',sources:['link'],url,pageContext:probe,instruction:'Generate one title check using this page.'}})
  assert.equal(generated.validation.ok,true);assert.equal(generated.artifacts.length,4)
  const saved=await call('ai_project_save',{request:{projectId:generated.projectId,destination:temporary,projectName:'generated'}})
  assert.equal(fs.readFileSync(path.join(saved.projectPath,'docs/项目流程.png')).subarray(0,4).toString('hex'),'89504e47')
  assert.equal(fs.readFileSync(path.join(saved.projectPath,'docs/业务流程与测试点.xmind')).subarray(0,2).toString(),'PK')
  await call('ai_feedback_create',{text:'Windows smoke feedback'})
  assert.equal((await call('ai_feedback_list')).sourceReadOnly,true)
  assert.equal((await call('ai_feedback_style_get')).css,'')
  await call('ai_operation_record',{action:'ai_adjust',status:'completed',summary:'password="private words" windows-local-test-key'})
  const logs=await call('ai_operation_list',{page:1,pageSize:20});assert.ok(logs.total>0);assert.equal(JSON.stringify(logs).includes('private words'),false);assert.equal(JSON.stringify(logs).includes('windows-local-test-key'),false)
  assert.equal(requests,1,'exactly one local mock SDK request')
  console.log('PASS: relocated Windows EXE, bundled Node/Python, WebView2 probe/route replacement/2 passing tests, real reports, SDK and PNG/XMind; original specs unchanged')
}catch(error){console.error(output);throw error}
finally{
  if(child&&child.exitCode===null){child.kill();await Promise.race([new Promise(resolve=>child.once('exit',resolve)),delay(3000)])}
  server.closeAllConnections();await new Promise(resolve=>server.close(resolve))
  fs.rmSync(temporary,{recursive:true,force:true})
}
