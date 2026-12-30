import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import http from 'node:http'
import { AiController } from './controller.mjs'
import { SettingsStore } from './settings.mjs'
import { ProposalStore } from './proposals.mjs'
import { discoverSkills, projectRoot, readSpec, specFile } from './files.mjs'
import { createPiSession } from './pi-session.mjs'
import { runProtocol } from './service.mjs'

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cypress-ai-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const project = path.join(directory, 'project')
  const home = path.join(directory, 'ai-home')
  fs.mkdirSync(path.join(project, 'cypress/e2e'), { recursive: true })
  const spec = 'cypress/e2e/example.cy.js'
  const original = "describe('页面', () => { it('标题', () => { cy.title().should('eq', '旧标题') }) })\n"
  fs.writeFileSync(path.join(project, spec), original)
  const skillPath = path.join(project, '.agents/skills/cypress/SKILL.md')
  fs.mkdirSync(path.dirname(skillPath), { recursive: true })
  fs.writeFileSync(skillPath, '---\nname: cypress\ndescription: 生成浏览器用例\n---\n使用 cy.get 和 should。')
  return { directory, project: projectRoot(project), home, spec, original, skillPath: fs.realpathSync(skillPath) }
}

function fakeSession(text, { wait = false } = {}) {
  let listener = () => {}
  let rejectPrompt
  return {
    messages: [], disposed: false, aborted: false,
    subscribe(fn) { listener = fn; return () => { listener = () => {} } },
    async prompt() {
      listener({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '正在生成' } })
      if (wait) await new Promise((_resolve, reject) => { rejectPrompt = reject })
      this.messages.push({ role: 'assistant', stopReason: 'stop' })
    },
    getLastAssistantText() { return text },
    async abort() { this.aborted = true; rejectPrompt?.(new Error('cancelled')) },
    dispose() { this.disposed = true; this.abort() },
  }
}

function result(f, extra = {}) {
  return { summary: '更新标题', specPath: f.spec, original: f.original, updated: f.original.replace('旧标题', '新标题'), pageScript: '', ...extra }
}

const tick = () => new Promise(resolve => setImmediate(resolve))

test('settings persist privately, never return API key, preserve blank key and explicitly clear', t => {
  const f = fixture(t)
  const store = new SettingsStore(f.home)
  assert.equal(store.public().hasApiKey, false)
  const saved = store.save({ provider: 'openai', model: 'example', apiKey: 'test-secret', skillPaths: [f.directory] })
  assert.equal(saved.hasApiKey, true)
  assert.equal('apiKey' in saved, false)
  assert.equal(JSON.stringify(saved).includes('test-secret'), false)
  store.save({ apiKey: '', model: 'another' })
  assert.equal(store.read().apiKey, 'test-secret')
  assert.equal(fs.statSync(path.join(f.home, 'settings.json')).mode & 0o777, 0o600)
  assert.equal(new SettingsStore(f.home).public().model, 'another')
  assert.equal(store.save({ clearApiKey: true }).hasApiKey, false)
  assert.throws(() => store.save({ baseUrl: 'file:///tmp/model' }), /HTTP/)
  assert.throws(() => store.save({ skillPaths: 'bad' }), /数组/)
})

test('skills discover project and configured SKILL.md, deduplicate and skip symlink cycles', t => {
  const f = fixture(t)
  const configured = path.join(f.directory, 'configured/SKILL.md')
  fs.mkdirSync(path.dirname(configured))
  fs.writeFileSync(configured, '---\nname: configured\ndescription: 测试\n---\n规则')
  fs.symlinkSync(path.dirname(configured), path.join(path.dirname(configured), 'loop'))
  const skills = discoverSkills(f.project, [configured, path.dirname(configured), f.skillPath])
  assert.equal(new Set(skills.map(item => item.path)).size, skills.length)
  assert.deepEqual(new Set(skills.map(item => item.name)), new Set(['cypress', 'configured', 'code-test-design', 'frontend-feedback-fix', 'test-case-design', 'page-test-design', 'case-test-design', 'docs-test-design', 'manu-test-design', 'setup-test-qa','runner-api','auto-generation','auto-review']))
})

test('review-only generation streams client id, preserves snapshot and applies exact stored proposal with backup', async t => {
  const f = fixture(t)
  const events = []
  const session = fakeSession(JSON.stringify(result(f)))
  const controller = new AiController({ home: f.home, createSession: async () => session, emit: event => events.push(event) })
  const proposal = await controller.dispatch('ai_generate', { id: 'client-1', project: f.project, spec: f.spec, instruction: '更新标题', skillPath: f.skillPath }, 'transport-1')
  assert.equal(fs.readFileSync(path.join(f.project, f.spec), 'utf8'), f.original)
  assert.ok(proposal.proposalId)
  assert.ok(events.some(event => event.data.type === 'text_delta' && event.data.id === 'client-1'))
  assert.ok(session.disposed)
  const applied = await controller.dispatch('ai_apply', { project: f.project, proposalId: proposal.proposalId, updated: 'ignored tampering' })
  assert.equal(applied.fileChanged, true)
  assert.equal(fs.readFileSync(applied.backupPath, 'utf8'), f.original)
  assert.equal(fs.readFileSync(path.join(f.project, f.spec), 'utf8'), proposal.updated)
  await assert.rejects(controller.dispatch('ai_apply', { project: f.project, proposalId: proposal.proposalId }), /不存在/)
})

test('adjusted cases are memory overlays and cannot be applied to the source file', async t => {
  const f = fixture(t)
  const overlay = f.original.replace('旧标题', '已有覆盖')
  const updated = overlay.replace('已有覆盖', '进一步调整')
  const session = fakeSession(JSON.stringify(result(f, { original: overlay, updated })))
  let sessionOptions
  const controller = new AiController({ home: f.home, createSession: async options => { sessionOptions = options; return session } })
  const proposal = await controller.dispatch('ai_adjust', {
    id: 'overlay', project: f.project, spec: f.spec, test: '页面 / 标题', instruction: '',
    skillPath: null, sourceOverride: overlay,
    caseDescription: '展示新标题', steps: [{ index: 1, command: 'cy.title()', description: '验证新标题' }],
  })
  assert.equal(proposal.original, overlay)
  assert.equal(sessionOptions.skillPath, undefined)
  assert.deepEqual(sessionOptions.skillPaths.map(file=>path.basename(path.dirname(file))),['runner-api','auto-generation','auto-review'])
  assert.equal(fs.readFileSync(path.join(f.project, f.spec), 'utf8'), f.original)
  assert.throws(() => controller.proposals.apply({ project: f.project, proposalId: proposal.proposalId }), /不会写入源文件/)
})

test('structured page-only adjustments survive the desktop page-context wrapper', async t => {
  const f = fixture(t)
  let prompt
  const session = fakeSession(JSON.stringify(result(f)))
  const basePrompt = session.prompt
  session.prompt = async text => { prompt = text; await basePrompt.call(session) }
  const controller = new AiController({ home: f.home, createSession: async () => session })
  const args = { id: 'structured-page', project: f.project, spec: f.spec, instruction: '', skillPath: null,
    pageContext: { currentPage: { url: 'http://localhost/current' }, requestedPage: { description: '页面标题布局已更新' } } }
  const proposal = await controller.dispatch('ai_adjust', args)
  assert.ok(proposal.proposalId)
  assert.match(prompt, /页面标题布局已更新/)
  assert.match(prompt, /currentPage/)
  await assert.rejects(controller.dispatch('ai_adjust', { ...args, pageContext: { currentPage: { url: 'http://localhost/current' }, requestedPage: {} } }), /请填写/)
})

test('apply refuses stale original, changed project and symlink targets', t => {
  const f = fixture(t)
  const proposals = new ProposalStore(f.home)
  const snapshot = readSpec(f.project, f.spec)
  const first = proposals.add(f.project, snapshot, result(f))
  fs.writeFileSync(snapshot.target, 'manual edit')
  assert.throws(() => proposals.apply({ project: f.project, proposalId: first.proposalId }), /已变化/)
  assert.equal(fs.readFileSync(snapshot.target, 'utf8'), 'manual edit')
  assert.throws(() => proposals.apply({ project: f.directory, proposalId: first.proposalId }), /不属于/)
  fs.unlinkSync(snapshot.target)
  const external = path.join(f.directory, 'outside.cy.js')
  fs.writeFileSync(external, f.original)
  fs.symlinkSync(external, snapshot.target)
  assert.throws(() => proposals.apply({ project: f.project, proposalId: first.proposalId }), /符号链接/)
  assert.equal(fs.readFileSync(external, 'utf8'), f.original)
})

test('proposals reject path escapes, model-modified original and non-spec writes', t => {
  const f = fixture(t)
  const store = new ProposalStore(f.home)
  const snapshot = readSpec(f.project, f.spec)
  for (const input of ['../outside.cy.js', 'src/app.js', 'cypress/no.js', '/tmp/out.cy.js']) {
    assert.throws(() => specFile(f.project, input), /仅允许/)
  }
  assert.throws(() => store.add(f.project, snapshot, result(f, { original: 'wrong' })), /快照/)
  assert.throws(() => store.add(f.project, snapshot, result(f, { specPath: 'cypress/e2e/other.cy.js' })), /未选中/)
})

test('new generation creates nested spec, and page-only proposals never execute script', t => {
  const f = fixture(t)
  const store = new ProposalStore(f.home)
  const specPath = 'cypress/e2e/generated/new.cy.ts'
  const proposal = store.add(f.project, readSpec(f.project, specPath), result(f, { specPath, original: '' }))
  const applied = store.apply({ project: f.project, proposalId: proposal.proposalId })
  assert.equal(applied.backupPath, null)
  assert.ok(fs.existsSync(path.join(f.project, specPath)))
  const pageScript = 'throw new Error("must not execute in service")'
  const page = store.add(f.project, readSpec(f.project, f.spec), result(f, { updated: f.original, pageScript }))
  const noWrite = store.apply({ project: f.project, proposalId: page.proposalId })
  assert.equal(noWrite.fileChanged, false)
  assert.equal(noWrite.pageScript, pageScript)
})

test('concurrent jobs are independent, cancel uses client id, duplicate jobs fail and dispose', async t => {
  const f = fixture(t)
  const sessions = []
  const controller = new AiController({ home: f.home, createSession: async () => {
    const session = fakeSession('', { wait: true }); sessions.push(session); return session
  } })
  const args = { project: f.project, spec: f.spec, instruction: '调整' }
  const one = controller.dispatch('ai_adjust', { ...args, id: 'one' }, 'a')
  const two = controller.dispatch('ai_adjust', { ...args, id: 'two' }, 'b')
  const rejectedOne = assert.rejects(one, /取消/)
  const rejectedTwo = assert.rejects(two, /取消/)
  await tick()
  await assert.rejects(controller.dispatch('ai_adjust', { ...args, id: 'one' }, 'c'), /正在运行/)
  assert.deepEqual(await controller.dispatch('ai_cancel', { id: 'one' }), { cancelled: ['one'] })
  await rejectedOne
  assert.equal(controller.active.has('two'), true)
  controller.cancel()
  await rejectedTwo
  assert.ok(sessions.every(session => session.disposed))
  assert.equal(controller.active.size, 0)
})

test('cancel while finalizing aborts the second prompt and creates no proposal', async t => {
  const f = fixture(t)
  const session = fakeSession('')
  let prompts = 0
  let rejectFinal
  session.setActiveToolsByName = names => assert.deepEqual(names, [])
  session.prompt = async () => {
    if (++prompts === 1) session.messages.push({ role: 'assistant', stopReason: 'toolUse' })
    else await new Promise((_resolve, reject) => { rejectFinal = reject })
  }
  session.abort = async () => { session.aborted = true; rejectFinal?.(new Error('cancelled')) }
  const controller = new AiController({ home: f.home, createSession: async () => session })
  const running = controller.dispatch('ai_adjust', { id: 'finalize', project: f.project, spec: f.spec, instruction: '调整' })
  const rejected = assert.rejects(running, /取消/)
  await tick()
  assert.equal(prompts, 2)
  controller.cancel('finalize')
  await rejected
  assert.ok(session.disposed && session.aborted)
  assert.equal(controller.proposals.proposals.size, 0)
})

test('cancel during session startup disposes late factory result and creates no proposal', async t => {
  const f = fixture(t)
  let ready
  const session = fakeSession(JSON.stringify(result(f)))
  const controller = new AiController({ home: f.home, createSession: () => new Promise(resolve => { ready = resolve }) })
  const job = controller.dispatch('ai_adjust', { id: 'startup', project: f.project, spec: f.spec, instruction: '调整' })
  const rejected = assert.rejects(job, /取消/)
  await tick()
  controller.cancel('startup')
  await rejected
  ready(session)
  await tick()
  assert.ok(session.disposed)
  assert.equal(controller.proposals.proposals.size, 0)
})

test('timeout aborts agent and reports failure; malformed output never writes spec', async t => {
  const f = fixture(t)
  const session = fakeSession('', { wait: true })
  const controller = new AiController({ home: f.home, timeoutMs: 20, createSession: async () => session })
  const keepAlive = setTimeout(() => {}, 100)
  try {
    await assert.rejects(controller.dispatch('ai_adjust', { id: 1, project: f.project, spec: f.spec, instruction: '调整' }), /超时/)
  } finally { clearTimeout(keepAlive) }
  assert.ok(session.aborted && session.disposed)
  const malformed = new AiController({ home: f.home, createSession: async () => fakeSession('not JSON') })
  await assert.rejects(malformed.dispatch('ai_adjust', { id: 2, project: f.project, spec: f.spec, instruction: '调整' }), /JSON/)
  assert.equal(fs.readFileSync(path.join(f.project, f.spec), 'utf8'), f.original)
})

test('JSONL protocol stays responsive to cancel while agent runs and returns skills array', async t => {
  const f = fixture(t)
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  output.on('data', data => { text += data.toString() })
  const running = runProtocol({ input, output, home: f.home, createSession: async () => fakeSession('', { wait: true }) })
  input.write('{invalid}\n')
  input.write(JSON.stringify({ id: 'transport', command: 'ai_adjust', args: { id: 'ui-job', project: f.project, spec: f.spec, instruction: '调整' } }) + '\n')
  await tick()
  input.write(JSON.stringify({ id: 'cancel', command: 'ai_cancel', args: { id: 'ui-job' } }) + '\n')
  input.write(JSON.stringify({ id: 'skills', command: 'ai_skills', args: { project: f.project } }) + '\n')
  input.end()
  await running
  const messages = text.trim().split('\n').map(line => JSON.parse(line))
  assert.ok(messages.some(message => message.id === 'cancel' && message.ok))
  assert.ok(messages.some(message => message.id === 'transport' && !message.ok && /取消/.test(message.error)))
  assert.ok(messages.some(message => message.event === 'ai-event' && message.data.id === 'ui-job'))
  assert.ok(Array.isArray(messages.find(message => message.id === 'skills').data))
  assert.equal(messages.filter(message => message.id === null && !message.ok).length, 1)
})

test('JSONL transports evidence above 4 MiB and correlates size-limit errors without losing the channel', async t => {
  const f=fixture(t),input=new PassThrough(),output=new PassThrough()
  let text=''
  output.on('data',chunk=>{text+=chunk.toString()})
  const running=runProtocol({input,output,home:f.home,createSession:async()=>fakeSession('')})
  const send=value=>input.write(JSON.stringify(value)+'\n')
  send({id:'ordinary-large',command:'ai_settings_get',padding:'x'.repeat(4*1024*1024)})
  send({id:'large-evidence',command:'ai_run_report',args:{project:f.project,deferPostReview:true,
    summary:{passed:0,failed:0,cancelled:false,tests:[]},evidence:{specs:[{path:f.spec,content:'x'.repeat(5*1024*1024)}],events:[]}}})
  send({id:'report-too-large',command:'ai_run_report',padding:'x'.repeat(32*1024*1024)})
  send({id:'still-ready',command:'ai_settings_get'})
  input.end()
  await running
  const messages=new Map(text.trim().split('\n').map(line=>{const message=JSON.parse(line);return[message.id,message]}))
  assert.match(messages.get('ordinary-large').error,/4 MiB/)
  assert.match(messages.get('report-too-large').error,/32 MiB/)
  assert.equal(messages.get('large-evidence').ok,true)
  const raw=messages.get('large-evidence').data.files.find(file=>file.path.endsWith('/evidence.json'))
  assert.equal(JSON.parse(raw.content).evidence.specs[0].content.length,5*1024*1024)
  assert.equal(messages.get('still-ready').ok,true)
  assert.equal(messages.has(null),false)
})

test('document upload transports base64 above 4 MiB and returns complete extracted text',async t=>{
  const f=fixture(t),input=new PassThrough(),output=new PassThrough()
  let text=''
  output.on('data',chunk=>{text+=chunk.toString()})
  const running=runProtocol({input,output,home:f.home,createSession:async()=>fakeSession('')})
  const html=`<h1>上传验收</h1><!--${'x'.repeat(4*1024*1024)}--><p>末尾需求必须保留</p>`
  input.end(JSON.stringify({id:'large-document',command:'ai_requirements_parse',args:{name:'完整需求.html',content:Buffer.from(html).toString('base64')}})+'\n')
  await running
  const result=JSON.parse(text.trim())
  assert.equal(result.id,'large-document')
  assert.equal(result.ok,true,result.error)
  assert.match(result.data.text,/上传验收/)
  assert.match(result.data.text,/末尾需求必须保留/)
})

test('provider errors redact saved API key in responses and stream events', async t => {
  const f = fixture(t)
  const events = []
  const controller = new AiController({ home: f.home, emit: event => events.push(event), createSession: async () => {
    throw new Error('Provider rejected private-fake-key')
  } })
  controller.settings.save({ apiKey: 'private-fake-key' })
  await assert.rejects(controller.dispatch('ai_adjust', { id: 'bad-key', project: f.project, spec: f.spec, instruction: '调整' }), error => {
    assert.equal(error.message, 'Provider rejected [redacted]')
    return true
  })
  assert.equal(JSON.stringify(events).includes('private-fake-key'), false)
})

test('actual built-in Pi model accepts runtime API key without making a model request', async t => {
  const f = fixture(t)
  const session = await createPiSession({
    project: f.project,
    settings: { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'fake-local-test-key', baseUrl: '' },
    signal: new AbortController().signal,
  })
  t.after(() => session.dispose())
  assert.equal(session.model.provider, 'openai')
  assert.match(session.systemPrompt,/响应优先直接内联/)
  assert.match(session.systemPrompt,/不要通过函数、展开、getter、计算字段/)
  assert.deepEqual(session.getActiveToolNames().sort(), ['project_list', 'project_read'])
})

test('actual three Pi SDKs use custom OpenAI SSE endpoint with only confined read-only tools', async t => {
  const f = fixture(t)
  let requestBody
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', data => { body += data })
    request.on('end', () => {
      requestBody = JSON.parse(body)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: JSON.stringify(result(f)) }, finish_reason: null }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`)
      response.end('data: [DONE]\n\n')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const controller = new AiController({ home: f.home })
  controller.settings.save({ provider: 'cypress-test', model: 'mock-model', baseUrl: `http://127.0.0.1:${server.address().port}/v1` })
  const configFile = path.join(fs.realpathSync(f.directory), 'config-package.json')
  fs.writeFileSync(configFile, JSON.stringify({ format:'ttt.config-package',schemaVersion:1,id:'sdk-guidance',version:'1.0.0',name:'SDK guidance',prompts:{system:'PACKAGE_SYSTEM_DATA_MARKER'},plugins:[{id:'guidance',version:'1.0.0',name:'Guidance',prompts:{generation:'PLUGIN_GENERATION_DATA_MARKER'}}] }))
  const review = await controller.dispatch('ai_config_package_preview', {path:configFile})
  await controller.dispatch('ai_config_package_install', {reviewId:review.reviewId,sha256:review.sha256})
  const proposal = await controller.dispatch('ai_adjust', { id: 'real-sdk', project: f.project, spec: f.spec, instruction: '调整标题' })
  assert.equal(proposal.updated, result(f).updated)
  assert.deepEqual(requestBody.tools.map(tool => tool.function.name).sort(), ['project_list', 'project_read'])
  assert.equal(requestBody.model, 'mock-model')
  const messageText = message => typeof message.content === 'string' ? message.content : message.content.map(part => part.text || '').join('\n')
  const systemMessage = messageText(requestBody.messages.find(message => message.role === 'system'))
  const userMessage = messageText(requestBody.messages.find(message => message.role === 'user'))
  assert.equal(systemMessage.includes('PACKAGE_SYSTEM_DATA_MARKER'), false)
  assert.match(systemMessage, /低优先级参考数据/)
  assert.match(userMessage, /PACKAGE_SYSTEM_DATA_MARKER/)
  assert.match(userMessage, /PLUGIN_GENERATION_DATA_MARKER/)
  const session = await createPiSession({ project: f.project, settings: controller.settings.read(), signal: new AbortController().signal })
  t.after(() => session.dispose())
  const read = session.agent.state.tools.find(tool => tool.name === 'project_read')
  await assert.rejects(read.execute('bad', { path: '/etc/passwd' }), /超出/)
  const guard = await session.agent.beforeToolCall({ toolCall: { name: 'bash' } })
  assert.equal(guard.block, true)
  const linkSession = await createPiSession({ project: f.project, skillPath: f.skillPath,
    includeProject: false, projectMode: true, settings: controller.settings.read(), signal: new AbortController().signal })
  t.after(() => linkSession.dispose())
  assert.match(linkSession.systemPrompt,/响应优先直接内联/)
  assert.match(linkSession.systemPrompt,/只能由静态字面值与已声明常量组成/)
  const linkRead = linkSession.agent.state.tools.find(tool => tool.name === 'project_read')
  await assert.rejects(linkRead.execute('source-denied', { path: path.join(f.project, f.spec) }), /超出/)
  const skill = await linkRead.execute('skill-allowed', { path: f.skillPath })
  assert.match(skill.content[0].text, /使用 cy.get/)
})
