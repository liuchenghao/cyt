import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'

// Requires built debug binary, Vite :14720, and an unused bridge :14721. Uses temporary AI settings.
const check = net.createServer()
await new Promise((resolve, reject) => { check.once('error', reject); check.listen(14721, '127.0.0.1', resolve) })
await new Promise(resolve => check.close(resolve))
const temporary = await mkdtemp(path.join(tmpdir(), 'cypress-project-edit-desktop-'))
const spec = 'cypress/e2e/page.cy.js'
const original = "describe('page', () => { it('original title', () => { cy.visit('/'); cy.get('h1').should('have.text', 'Home') }) })"
const edited = original.replace('original title', 'edited title')
const draft = {projectName:'edited project',summary:'temporary desktop edit verification',files:[{path:spec,content:original}]}
let requests = 0
const server = http.createServer((request, response) => {
  if (request.method === 'GET') {
    response.writeHead(200, {'content-type':'text/html'})
    return response.end('<!doctype html><html><body><h1>Home</h1></body></html>')
  }
  request.resume()
  request.on('end', () => {
    requests++
    response.writeHead(200, {'content-type':'text/event-stream'})
    const chunk = (delta, finish_reason) => `data: ${JSON.stringify({id:'edit-check',object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})}\n\n`
    response.end(chunk({role:'assistant',content:JSON.stringify(draft)},null)+chunk({},'stop')+'data: [DONE]\n\n')
  })
})
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
const url = `http://127.0.0.1:${server.address().port}`
let child
let output = ''
const delay = ms => new Promise(resolve => setTimeout(resolve,ms))
async function call(command, request = {}) {
  const response = await fetch('http://127.0.0.1:14721/call', {method:'POST',headers:{origin:'http://localhost:14720','content-type':'application/json'},
    body:JSON.stringify({command,args:command.startsWith('ai_project_') ? {request} : request}),signal:AbortSignal.timeout(90000)})
  const result = await response.json()
  if (!result.ok) throw new Error(result.error)
  return result.data
}
try {
  child = spawn(path.resolve('target/debug/cypress-tauri'), [], {env:{...process.env,CYPRESS_TAURI_AI_HOME:path.join(temporary,'ai')},stdio:['ignore','pipe','pipe']})
  child.stdout.on('data',data=>{output+=data})
  child.stderr.on('data',data=>{output+=data})
  child.on('error',error=>{output+=error.message})
  let ready = false
  for (let i=0;i<100;i++) {
    if (child.exitCode != null) break
    try {await call('app_info');ready=true;break} catch {await delay(100)}
  }
  assert.equal(ready,true,output)
  const owner = execFileSync('lsof',['-t','-iTCP:14721','-sTCP:LISTEN'],{encoding:'utf8'}).trim()
  assert.equal(owner,String(child.pid),'must never modify another app\'s settings')
  await call('ai_settings_save',{settings:{provider:'project-edit-check',model:'mock-model',baseUrl:url+'/v1',apiKey:'local-mock-key'}})
  const snapshot = await call('probe_page_url',{url})
  const generated = await call('ai_project_generate',{id:'project-edit-check',sources:['link'],url,pageContext:snapshot,instruction:'Generate one title test.'})
  assert.equal(generated.validation.ok,true)
  await assert.rejects(call('ai_project_update',{projectId:generated.projectId,files:[{path:'cypress.config.js',content:'throw 1'}]}),/配置|路径/)
  const invalid = await call('ai_project_update',{projectId:generated.projectId,files:[{path:spec,content:"it('bad', () => cy.unsupported())"}]})
  assert.notEqual(invalid.projectId,generated.projectId)
  assert.equal(invalid.validation.ok,false)
  await assert.rejects(call('ai_project_save',{projectId:generated.projectId,destination:temporary,projectName:'stale'}),/语法检查/)
  await assert.rejects(call('ai_project_save',{projectId:invalid.projectId,destination:temporary,projectName:'invalid'}),/语法检查/)
  const corrected = await call('ai_project_update',{projectId:invalid.projectId,files:[{path:spec,content:edited}]})
  assert.equal(corrected.validation.ok,true)
  assert.notEqual(corrected.projectId,invalid.projectId)
  await assert.rejects(call('ai_project_save',{projectId:invalid.projectId,destination:temporary,projectName:'stale-edit'}),/语法检查/)
  assert.equal(corrected.summary,generated.summary)
  assert.deepEqual(corrected.files[0],generated.files[0],'host configuration stays unchanged')
  const saved = await call('ai_project_save',{projectId:corrected.projectId,destination:temporary,projectName:'edited'})
  assert.equal(await readFile(path.join(saved.projectPath,spec),'utf8'),edited)
  const info = await call('open_project',{path:saved.projectPath})
  const summary = await call('run_specs',{request:{project:saved.projectPath,specs:info.specs,browser:'webview://tauri',headless:false,keepOpen:false}})
  assert.equal(summary.failed,0,JSON.stringify(summary))
  assert.equal(summary.passed,1)
  assert.equal(requests,1,'manual edits do not call the model')
  console.log('PASS: actual Pi SDK → local mock SSE → draft → invalid manual edit/save rejected → corrected edit → new validation ID → save/load/run: 1 passed; config unchanged and stale revisions rejected')
} catch(error) {console.error(output);throw error}
finally {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM')
    await Promise.race([new Promise(resolve=>child.once('exit',resolve)),delay(3000)])
    if (child.exitCode === null) child.kill('SIGKILL')
  }
  server.closeAllConnections()
  await new Promise(resolve=>server.close(resolve))
  await rm(temporary,{recursive:true,force:true})
}
