import assert from 'node:assert/strict'
import { spawn, execFileSync, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'

// Requires built debug binary and Vite :14720, or TTT_TEST_BINARY pointing to a packaged app.
// Both modes require an unused bridge :14721 and use temporary AI settings.
const packagedBinary = process.env.TTT_TEST_BINARY || process.env.CYPRESS_TAURI_TEST_BINARY
const binary = path.resolve(packagedBinary || 'target/debug/ttt')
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
  let body=''
  request.on('data',data=>body+=data)
  request.on('end', () => {
    requests++
    const input=JSON.parse(body)
    const messages=input.messages.flatMap(message=>Array.isArray(message.content)?message.content.filter(item=>item.type==='text').map(item=>item.text):[message.content || ''])
    const frontend=messages.find(message=>message.startsWith('{"task":"frontend feedback repair proposal"'))
    let proposal=draft
    if(frontend) {
      const source=JSON.parse(frontend).sources.find(file=>file.path==='src/styles.css')
      proposal={summary:'Native feedback static proposal; manually review before application',changes:[{path:'src/styles.css',updated:source.content+'\n/* Native feedback integration fixture: review only. */\n'}]}
    }
    response.writeHead(200, {'content-type':'text/event-stream'})
    const chunk = (delta, finish_reason) => `data: ${JSON.stringify({id:'edit-check',object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})}\n\n`
    response.end(chunk({role:'assistant',content:JSON.stringify(proposal)},null)+chunk({},'stop')+'data: [DONE]\n\n')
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
  const environment={...process.env,TTT_AI_HOME:path.join(temporary,'ai')}
  if(packagedBinary) {
    environment.HOME=temporary;environment.PATH='/usr/bin:/bin'
    for(const key of ['TTT_NODE','TTT_PYTHON','CYPRESS_TAURI_NODE','CYPRESS_TAURI_PYTHON','NODE_PATH','NODE_OPTIONS','PYTHONHOME','PYTHONPATH'])delete environment[key]
  }
  child = spawn(binary, [], {cwd:packagedBinary?temporary:process.cwd(),env:environment,stdio:['ignore','pipe','pipe']})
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
  if(packagedBinary) {
    const example=await call('example_path')
    assert.ok(example.startsWith(temporary),'installed example must be writable and outside app resources')
    assert.ok((await call('open_project',{path:example})).specs.length)
    const settings=await call('ai_settings_get')
    assert.equal(settings.hasApiKey,false,'bundle must never ship local credentials')
  }
  await call('ai_settings_save',{settings:{provider:'project-edit-check',model:'mock-model',baseUrl:url+'/v1',apiKey:'local-mock-key'}})
  const snapshot = await call('probe_page_url',{url})
  const generated = await call('ai_project_generate',{id:'project-edit-check',sources:['link'],url,pageContext:snapshot,instruction:'Generate one title test.'})
  assert.equal(generated.validation.ok,true)
  assert.equal(generated.artifacts.length,4)
  assert.match(generated.artifacts.find(file=>file.path.endsWith('测试用例.md')).content,/original title/)
  assert.match(generated.files[0].content,/attachReports/)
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
  assert.match(corrected.artifacts.find(file=>file.path.endsWith('测试用例.md')).content,/edited title/)
  assert.deepEqual(corrected.files[0],generated.files[0],'host configuration stays unchanged')
  const saved = await call('ai_project_save',{projectId:corrected.projectId,destination:temporary,projectName:'edited'})
  assert.equal(await readFile(path.join(saved.projectPath,spec),'utf8'),edited)
  const png=await readFile(path.join(saved.projectPath,'docs/项目流程.png'))
  assert.equal(png.subarray(0,4).toString('hex'),'89504e47')
  assert.equal((await readFile(path.join(saved.projectPath,'docs/业务流程与测试点.xmind'))).subarray(0,2).toString(),'PK')
  const docs=await call('generate_project_documents',{project:saved.projectPath})
  assert.equal(docs.artifacts.length,4)
  assert.ok(docs.directory.startsWith(path.join(saved.projectPath,'docs')))
  const info = await call('open_project',{path:saved.projectPath})
  const summary = await call('run_specs',{request:{project:saved.projectPath,specs:info.specs,browser:'webview://tauri',headless:false,keepOpen:false,round:1}})
  assert.equal(summary.failed,0,JSON.stringify(summary))
  assert.equal(summary.passed,1)
  assert.equal(summary.report.files.length,2)
  assert.match(await readFile(summary.report.files[0].path,'utf8'),/通过：1/)
  assert.match(await readFile(summary.report.files[1].path,'utf8'),/测试执行报告/)
  const failed=await call('run_specs',{request:{project:saved.projectPath,specs:info.specs,browser:'webview://tauri',headless:false,keepOpen:false,round:2,
    overrides:{[spec]:edited.replace("'Home'","'Deliberate missing title'")}}})
  assert.equal(failed.failed,1)
  const report=await call('ai_report_batch',{project:saved.projectPath,reportIds:[summary.report.reportId,failed.report.reportId],requestedRounds:2,cancelled:false})
  assert.match(await readFile(report.files[0].path,'utf8'),/通过：1/)
  assert.match(await readFile(report.files[0].path,'utf8'),/失败：1/)
  await assert.rejects(call('ai_report_batch',{project:saved.projectPath,reportIds:[summary.report.reportId,report.reportId],requestedRounds:2,cancelled:false}),/原始运行报告/)
  const configPath=path.join(saved.projectPath,'cypress.config.js')
  const config=await readFile(configPath,'utf8')
  const extra=path.join(saved.projectPath,'cypress/e2e/extra.cy.js')
  await writeFile(extra,edited)
  await assert.rejects(call('generate_project_documents',{project:saved.projectPath}),/规格清单/)
  await rm(extra)
  await writeFile(configPath,config.replace(url,'http://example.invalid'))
  await assert.rejects(call('generate_project_documents',{project:saved.projectPath}),/baseUrl/)
  await writeFile(configPath,config)
  assert.equal(await readFile(path.join(saved.projectPath,spec),'utf8'),edited)
  await assert.rejects(call('ai_project_build',{projectId:corrected.projectId,design:[]}),/内部/)
  await assert.rejects(call('ai_run_report',{project:saved.projectPath,summary:{passed:999,failed:0,cancelled:false,tests:[]}}),/内部/)
  // Legacy Chrome's macOS helper needs the real user HOME; AI credentials still use an isolated home.
  const cli=await promisify(execFile)(binary,['run','--project',saved.projectPath],{cwd:packagedBinary?temporary:process.cwd(),env:{...environment,HOME:process.env.HOME,TTT_AI_HOME:path.join(temporary,'ai-cli')},timeout:90000,maxBuffer:1024*1024})
  assert.match(cli.stdout,/通过 1\s+失败 0/)
  assert.match(cli.stdout,/测试报告：/)
  const frontendOriginal=await readFile(path.resolve('src/styles.css'),'utf8')
  await call('ai_feedback_config',{enabled:false})
  const feedback=await call('ai_feedback_create',{text:'生成页按钮布局需要检查',title:'Native feedback fixture'})
  await call('ai_operation_record',{action:'ai_adjust',status:'started',spec,test:'edited title',instructionSummary:'调整标题 password="private words"'})
  const eventsController=new AbortController()
  const eventResponse=await fetch('http://127.0.0.1:14721/events',{signal:eventsController.signal})
  const eventReader=eventResponse.body.getReader()
  let feedbackEvents=''
  const readingEvents=(async()=>{try {while(true){const {done,value}=await eventReader.read();if(done)break;feedbackEvents+=new TextDecoder().decode(value)}}catch { /* Explicit subscription cleanup. */ }})()
  const repair=await call('ai_feedback_run',{feedbackIds:[feedback.id]})
  let repairResult
  for(let index=0;index<150;index++) {
    repairResult=(await call('ai_feedback_list')).repairs.find(item=>item.id===repair.id)
    if(!['queued','running'].includes(repairResult.state))break
    await delay(100)
  }
  assert.equal(repairResult.state,'proposed',JSON.stringify(repairResult))
  for(let index=0;index<40&&!feedbackEvents.includes('"state":"proposed"');index++)await delay(50)
  assert.match(feedbackEvents,/ai-feedback-event/)
  assert.match(feedbackEvents,/"state":"proposed"/)
  eventsController.abort();await readingEvents
  assert.equal(repairResult.validation.businessRegression,'not-run')
  assert.equal(repairResult.files[0].path,'src/styles.css')
  assert.equal(await readFile(path.resolve('src/styles.css'),'utf8'),frontendOriginal,'native feedback must not apply automatically')
  const operations=await call('ai_operation_list',{limit:200})
  assert.ok(operations.operations.some(item=>item.action==='ai_adjust'&&item.test==='edited title'))
  assert.equal(JSON.stringify(operations).includes('private words'),false)
  assert.equal(JSON.stringify(operations).includes('local-mock-key'),false)
  const operationPage=await call('ai_operation_list',{page:1,pageSize:2})
  assert.ok(operationPage.total>=operations.operations.length)
  assert.equal(operationPage.operations.length,2)
  assert.equal(operationPage.page,1)
  const feedbackPage=await call('ai_feedback_history',{kind:'feedback',page:1,pageSize:20})
  assert.equal(feedbackPage.total,1)
  assert.equal(feedbackPage.entries[0].id,feedback.id)
  const updatesPage=await call('ai_feedback_history',{kind:'updates',page:1,pageSize:20})
  assert.equal(updatesPage.entries[0].id,repair.id)
  assert.equal(updatesPage.entries[0].state,'proposed')
  assert.deepEqual(updatesPage.entries[0].files,['src/styles.css'])
  assert.equal(JSON.stringify(updatesPage).includes('originalSha256'),false)
  assert.equal(JSON.stringify(updatesPage).includes('review only.'),false)
  await assert.rejects(call('ai_feedback_history',{kind:'updates',page:0}),/页码/)
  await assert.rejects(call('ai_workflow_host_state',{busy:false}),/内部/)
  assert.equal(requests,2,'one spec generation and one review-only frontend feedback proposal; edits and CLI do not call the model')
  if(packagedBinary) {
    assert.equal((await call('ai_feedback_list')).sourceReadOnly,true)
    for(const command of ['ai_feedback_apply','ai_feedback_rollback'])await assert.rejects(call(command,{repairId:repair.id}),/安装版不能直接修改/)
    console.log('PASS: relocated installed app with system-only PATH and no source/Vite/Node/Python overrides → writable bundled example, private settings, SDK, PNG/XMind, real WebView runs, reports and read-only repair review')
  }
  console.log('PASS: actual Pi SDK → local mock SSE → draft/documents/edit/save/run/report + native feedback persistence/static proposal/operation redaction; source unchanged, no automatic apply, internal command spoofing rejected')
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
