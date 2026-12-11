import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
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
const server = http.createServer((request, response) => {
  if (request.method === 'GET') {
    response.writeHead(200, { 'content-type': 'text/html' })
    return response.end('<!doctype html><html><body><h1>Kitchen</h1></body></html>')
  }
  let body = ''
  request.on('data', data => { body += data })
  request.on('end', () => {
    modelRequests.push(JSON.parse(body))
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ id: 'smoke', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
    response.write(chunk({ role: 'assistant', content: JSON.stringify(proposal) }, null))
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
  const running = call('run_specs', { request: { project, specs: [spec], browser: 'webview://tauri', headless: false, baseUrl: endpoint, keepOpen: true } })
  // Attach rejection immediately while waiting for the pause boundary.
  let runError
  running.catch(error => { runError = error })
  await delay(300)
  await call('pause_run')
  if (runError) throw runError
  const context = JSON.parse(await call('ai_page_context'))
  assert.equal(context.url.startsWith(endpoint), true)
  const request = { id: 'desktop-smoke', project, spec, test: 'smoke / title', instruction: '缩短等待，并在当前页面设置标记', pageContext: '保留用户指定页面说明' }
  const result = await call('ai_adjust', { request })
  assert.equal(result.validation.ok, true, JSON.stringify(result.validation))
  assert.equal(result.updated, updated)
  assert.equal(modelRequests[0].model, 'mock-model', 'desktop settings select the model used by the real Pi request')
  assert.match(JSON.stringify(modelRequests[0].messages), /保留用户指定页面说明/)
  assert.match(JSON.stringify(modelRequests[0].messages), /currentPage/)
  const applied = await call('ai_apply', { request: { project, proposalId: result.proposalId } })
  assert.equal(await readFile(applied.backupPath, 'utf8'), original)
  assert.equal(await readFile(path.join(project, spec), 'utf8'), updated)
  await call('ai_page_apply', { script: result.pageScript })
  const changed = JSON.parse(await call('ai_page_context'))
  assert.match(changed.html, /data-ai-adjusted="yes"/)
  await call('resume_run')
  const summary = await running
  assert.equal(summary.failed, 0, JSON.stringify(summary))
  assert.equal(summary.passed, 1, JSON.stringify(summary))
  const rerun = await call('run_specs', { request: { project, specs: [spec], browser: 'webview://tauri', headless: false, baseUrl: endpoint, keepOpen: true, untilSpec: spec, untilTest: 'smoke / title', untilCommand: 0 } })
  assert.equal(rerun.failed, 0, JSON.stringify(rerun))
  assert.equal(rerun.tests[0].status, 'pinned')
  proposal.original = updated
  const generated = await call('ai_generate', { request: { ...request, id: 'desktop-generate', skillPath: skills[0].path } })
  assert.equal(generated.validation.ok, true)
  console.log('PASS: desktop → Rust → Node → actual Pi SDK → mock SSE → parser → backup/apply; WebView pause/context/page apply/resume: 1 passed, 0 failed')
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
