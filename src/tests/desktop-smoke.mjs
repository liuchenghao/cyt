import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import http from 'node:http'

// Explicit desktop smoke check: requires a built debug binary, Vite :14720,
// a free bridge :14721 and a macOS desktop session. Uses temporary files only.
const temporary = await mkdtemp(path.join(tmpdir(), 'cypress-desktop-smoke-'))
const project = path.join(temporary, 'project')
const spec = 'cypress/e2e/smoke.cy.js'
const original = "describe('smoke', () => { it('title', () => { cy.visit('/'); cy.wait(1500); cy.get('h1').should('have.text', 'Kitchen') }) })\n"
const updated = original.replace('1500', '50')
const proposal = { summary: '缩短示例等待', specPath: spec, original, updated, pageScript: "document.body.dataset.aiAdjusted = 'yes'" }
const modelRequests = []
let invalidProject = false
const projectDraft = { projectName: '页面批次', summary: '依据探测标题设计', files: [{path: 'cypress/e2e/page.cy.js', content: updated}] }
const server = http.createServer((request, response) => {
  if (request.method === 'GET') {
    response.writeHead(200, { 'content-type': 'text/html' })
    return response.end('<!doctype html><html><body><h1>Kitchen</h1><input type="password" value="private-password"><input type="hidden" value="private-token"></body></html>')
  }
  let body = ''
  request.on('data', data => { body += data })
  request.on('end', () => {
    const input = JSON.parse(body)
    modelRequests.push(input)
    const generatingProject = JSON.stringify(input.messages).includes('请生成一批可审阅的 Cypress E2E 测试项目')
    const output = generatingProject ? invalidProject
      ? { ...projectDraft, files: [{path:'cypress/e2e/bad.cy.js',content:'this is not Cypress'}] }
      : projectDraft : proposal
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ id: 'smoke', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
    response.write(chunk({ role: 'assistant', content: JSON.stringify(output) }, null))
    response.end(chunk({}, 'stop') + 'data: [DONE]\n\n')
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const endpoint = `http://127.0.0.1:${server.address().port}`
let child
let output = ''
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function call(command, args = {}) {
  const response = await fetch('http://127.0.0.1:14721/call', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command, args }),
  })
  const value = await response.json()
  if (!value.ok) throw new Error(value.error)
  return value.data
}
try {
  await mkdir(path.join(project, 'cypress/e2e'), { recursive: true })
  await mkdir(path.join(project, '.agents/skills/smoke'), { recursive: true })
  await writeFile(path.join(project, 'cypress.config.js'), `export default {e2e:{baseUrl:'${endpoint}'}}`)
  await writeFile(path.join(project, spec), original)
  await writeFile(path.join(project, '.agents/skills/smoke/SKILL.md'), '---\nname: smoke\ndescription: 桌面集成测试\n---\n检查页面标题。\n')
  child = spawn(path.resolve('target/debug/cypress-tauri'), [], {
    env: { ...process.env, CYPRESS_TAURI_AI_HOME: path.join(temporary, 'ai') }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', data => { output += data })
  child.stderr.on('data', data => { output += data })
  child.on('error', error => { output += error.message })
  let ready = false
  for (let i = 0; i < 100; i++) {
    try { await call('app_info'); ready = true; break } catch { await delay(100) }
  }
  assert.ok(ready, `桌面启动失败: ${output}`)
  await call('ai_settings_save', { settings: { provider: 'desktop-smoke', model: 'mock-model', baseUrl: endpoint + '/v1' } })
  const settings = await call('ai_settings_get')
  assert.equal(settings.model, 'mock-model')
  assert.equal('apiKey' in settings, false)
  const skills = await call('ai_skills', { project })
  assert.equal(skills.length, 2)
  // Link generation must work before any runner session exists (the reported UI failure).
  const probed = await call('probe_page_url', { url: endpoint })
  assert.match(probed.html, /Kitchen/)
  assert.equal(JSON.stringify(probed).includes('private-password'), false)
  assert.equal(JSON.stringify(probed).includes('private-token'), false)
  const projectRequest = {id:'desktop-project',source:'url',url:endpoint,instruction:'根据标题生成本批次用例',pageContext:probed}
  const batch = await call('ai_project_generate', {request:projectRequest})
  assert.equal(batch.validation.ok, true, JSON.stringify(batch.validation))
  const savedBatch = await call('ai_project_save', {request:{projectId:batch.projectId,destination:path.join(temporary,'batches'),projectName:'batch-1'}})
  const savedInfo = await call('open_project', {path:savedBatch.projectPath})
  assert.deepEqual(savedInfo.specs, ['cypress/e2e/page.cy.js'])
  assert.equal(savedInfo.baseUrl, endpoint + '/')
  assert.equal(JSON.parse(await readFile(path.join(savedBatch.projectPath,'.cypress-tauri-project.json'),'utf8')).source, 'url')
  const batchRun = await call('run_specs', {request:{project:savedBatch.projectPath,specs:savedInfo.specs,browser:'webview://tauri',headless:false,keepOpen:true}})
  assert.equal(batchRun.passed, 1, JSON.stringify(batchRun))
  assert.equal(batchRun.failed, 0, JSON.stringify(batchRun))
  const codeBatch = await call('ai_project_generate', {request:{...projectRequest,id:'desktop-code',source:'project',project}})
  assert.equal(codeBatch.validation.ok, true)
  assert.equal(codeBatch.sourceProject, await realpath(project))
  invalidProject = true
  const invalid = await call('ai_project_generate', {request:{...projectRequest,id:'desktop-bad'}})
  assert.equal(invalid.validation.ok, false)
  await assert.rejects(call('ai_project_save', {request:{projectId:invalid.projectId,destination:temporary,projectName:'must-not-save'}}), /语法检查/)
  invalidProject = false
  console.log('PASS: direct link probe without a runner session → real Pi SDK → batch project → save/load/run: 1 passed, 0 failed; code mode and invalid-spec save gate verified')
  const running = call('run_specs', { request: { project, specs: [spec], browser: 'webview://tauri', headless: false, baseUrl: endpoint, keepOpen: true } })
  // Attach rejection immediately while waiting for the pause boundary.
  let runError
  running.catch(error => { runError = error })
  await delay(300)
  await call('pause_run')
  if (runError) throw runError
  const context = JSON.parse(await call('ai_page_context'))
  assert.equal(context.url.startsWith(endpoint), true)
  const request = { id: 'desktop-smoke', project, spec, test: 'smoke / title', instruction: '', skillPath: null,
    pageContext: { url: endpoint, description: '保留用户指定页面说明，并缩短等待' } }
  const result = await call('ai_adjust', { request })
  assert.equal(result.validation.ok, true, JSON.stringify(result.validation))
  assert.equal(result.updated, updated)
  const adjustRequest = modelRequests.find(input => JSON.stringify(input.messages).includes('保留用户指定页面说明'))
  assert.equal(adjustRequest.model, 'mock-model', 'desktop settings select the model used by the real Pi request')
  assert.match(JSON.stringify(adjustRequest.messages), /保留用户指定页面说明/)
  assert.match(JSON.stringify(adjustRequest.messages), /currentPage/)
  await assert.rejects(call('ai_apply', { request: { project, proposalId: result.proposalId } }), /语法检查|不会写入源文件/)
  assert.equal(await readFile(path.join(project, spec), 'utf8'), original)
  const incremental = updated.replace('50', '20')
  proposal.original = updated
  proposal.updated = incremental
  const second = await call('ai_adjust', { request: { ...request, id: 'desktop-adjust-again', sourceOverride: updated,
    pageContext: { description: '再次缩短等待，保留其余用例' } } })
  assert.equal(second.validation.ok, true)
  assert.equal(second.original, updated)
  assert.equal(second.updated, incremental)
  assert.equal(await readFile(path.join(project, spec), 'utf8'), original)
  await call('ai_page_apply', { script: result.pageScript })
  const changed = JSON.parse(await call('ai_page_context'))
  assert.match(changed.html, /data-ai-adjusted="yes"/)
  await call('resume_run')
  const summary = await running
  assert.equal(summary.failed, 0, JSON.stringify(summary))
  assert.equal(summary.passed, 1, JSON.stringify(summary))
  const rerunRequest = { project, specs: [spec], browser: 'webview://tauri', headless: false, baseUrl: endpoint,
    keepOpen: true, untilSpec: spec, untilTest: 'smoke / title', untilCommand: 0 }
  const rerun = await call('run_specs', { request: { ...rerunRequest, overrides: { [spec]: incremental } } })
  assert.equal(rerun.failed, 0, JSON.stringify(rerun))
  assert.equal(rerun.passed, 1, JSON.stringify(rerun))
  assert.equal(rerun.tests[0].status, 'passed')
  assert.equal(await readFile(path.join(project, spec), 'utf8'), original)
  // A failing in-memory version proves that the desktop run request reaches the executor.
  const failing = incremental.replace("'Kitchen'", "'Overlay missing'")
  const failure = await call('run_specs', { request: { ...rerunRequest, overrides: { [spec]: failing } } })
  assert.equal(failure.failed, 1, JSON.stringify(failure))
  assert.equal(failure.tests[0].status, 'failed')
  const restored = await call('run_specs', { request: { ...rerunRequest, overrides: {} } })
  assert.equal(restored.failed, 0, JSON.stringify(restored))
  assert.equal(restored.passed, 1, JSON.stringify(restored))
  assert.equal(restored.tests[0].status, 'passed')
  assert.equal(await readFile(path.join(project, spec), 'utf8'), original)
  proposal.original = original
  proposal.updated = updated
  const generated = await call('ai_generate', { request: { ...request, instruction: '生成可审阅的标题用例', id: 'desktop-generate', skillPath: skills[0].path } })
  assert.equal(generated.validation.ok, true)
  const applied = await call('ai_apply', { request: { project, proposalId: generated.proposalId } })
  assert.equal(await readFile(applied.backupPath, 'utf8'), original)
  assert.equal(await readFile(path.join(project, spec), 'utf8'), updated)
  console.log('PASS: desktop → Rust → Node → actual Pi SDK → mock SSE → structured adjustment with no Skill → incremental memory runs → expected failure → restore; source unchanged; generation backup/apply preserved; WebView pause/context/page apply/resume passed')
} catch (error) {
  console.error(output)
  throw error
} finally {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM')
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(3000)])
    if (child.exitCode === null) child.kill('SIGKILL')
  }
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await rm(temporary, { recursive: true, force: true })
}
