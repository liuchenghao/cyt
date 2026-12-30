import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { AiController } from './controller.mjs'
import { GeneratedProjectStore } from './projects.mjs'

const spec = "describe('首页',()=>{it('标题',()=>{cy.visit('/');cy.get('h1').should('have.text','Kitchen')})})"
const draft = { projectName: '首页', summary: '根据页面标题生成', files: [{ path: 'cypress/e2e/home/title.cy.js', content: spec }] }
const args = { source: 'url', url: 'http://localhost:8888', instruction: '覆盖标题', pageContext: { url: 'http://localhost:8888/', html: '<h1>Kitchen</h1>' } }
function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cypress-projects-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
function session(output = JSON.stringify(draft)) {
  return { messages: [], disposed: false, model: { provider: 'custom', id: 'configured' },
    subscribe() { return () => {} }, async prompt() { this.messages.push({ role: 'assistant', stopReason: 'stop' }) },
    getLastAssistantText() { return output }, dispose() { this.disposed = true }, abort() {}, setActiveToolsByName() {} }
}

test('each batch saves an independent loadable project, preserves existing directories and stores provenance', t => {
  const root = directory(t)
  const store = new GeneratedProjectStore()
  const first = store.add(JSON.stringify(draft), { baseUrl: args.url, source: 'url' })
  const second = store.add(JSON.stringify(draft), { baseUrl: args.url, source: 'project', sourceProject: '/source' })
  const destination = path.join(root, 'nested/projects')
  const saved = store.save({ projectId: first.projectId, destination, projectName: 'batch-1' })
  assert.match(fs.readFileSync(path.join(saved.projectPath, 'cypress.config.js'), 'utf8'), /baseUrl: "http:\/\/localhost:8888\/"/)
  assert.equal(fs.readFileSync(path.join(saved.projectPath, draft.files[0].path), 'utf8'), spec)
  assert.equal(JSON.parse(fs.readFileSync(path.join(saved.projectPath, '.ttt-project.json'))).source, 'url')
  assert.throws(() => store.save({ projectId: second.projectId, destination, projectName: 'batch-1' }), /已存在/)
  assert.equal(fs.readFileSync(path.join(saved.projectPath, draft.files[0].path), 'utf8'), spec)
  assert.throws(() => store.save({ projectId: second.projectId, destination, projectName: '../escape' }), /项目名称/)
  const other = store.save({ projectId: second.projectId, destination, projectName: 'batch-2' })
  assert.equal(JSON.parse(fs.readFileSync(path.join(other.projectPath, '.ttt-project.json'))).sourceProject, '/source')
  assert.throws(() => store.save({ projectId: first.projectId, destination }), /不存在/)
})

test('generated projects disable the omitted Cypress support file, with and without a page URL', async t => {
  const root = directory(t)
  const store = new GeneratedProjectStore()
  for (const [name, baseUrl] of [['with-link', args.url], ['without-link', '']]) {
    const project = store.add(JSON.stringify({ ...draft, files: [...draft.files,
      { path: 'cypress.config.js', content: "export default {e2e:{supportFile:'cypress/support/missing.js'}}" },
    ] }), { baseUrl })
    const saved = store.save({ projectId: project.projectId, destination: root, projectName: name })
    const { default: config } = await import(pathToFileURL(path.join(saved.projectPath, 'cypress.config.js')).href)
    assert.equal(config.e2e.supportFile, false, 'official Cypress must not search for a support file that the generator does not emit')
    assert.equal(fs.existsSync(path.join(saved.projectPath, 'cypress/support/e2e.js')), false)
    assert.equal(fs.readFileSync(path.join(saved.projectPath, draft.files[0].path), 'utf8'), spec)
  }
})

test('project output rejects traversal, duplicates, empty files and unsafe URLs; host controls config', () => {
  const store = new GeneratedProjectStore()
  for (const relative of ['../outside.cy.js', 'cypress/e2e/../../outside.cy.js', 'cypress/e2e/./home.cy.js', 'cypress/e2e//home.cy.js', '/tmp/out.cy.js', 'src/app.js']) {
    assert.throws(() => store.add(JSON.stringify({ ...draft, files: [{ path: relative, content: spec }] }), { baseUrl: args.url }), /路径无效/)
  }
  assert.throws(() => store.add(JSON.stringify({ ...draft, files: [draft.files[0], draft.files[0]] }), { baseUrl: args.url }), /路径无效/)
  assert.throws(() => store.add(JSON.stringify({ ...draft, files: [{ path: 'cypress/e2e/empty.cy.js', content: '' }] }), { baseUrl: args.url }), /内容/)
  assert.throws(() => store.add(JSON.stringify(draft), { baseUrl: 'file:///tmp/page' }), /HTTP/)
  assert.throws(() => store.add(JSON.stringify(draft), { baseUrl: 'http://secret@example.test' }), /凭据/)
  const project = store.add(JSON.stringify({ ...draft, baseUrl: 'http://untrusted.test', files: [...draft.files, { path: 'cypress.config.ts', content: 'throw 1' }] }), { baseUrl: args.url })
  assert.equal(project.files[0].path, 'cypress.config.js')
  assert.ok(project.files[0].content.includes(args.url))
  assert.equal(project.files.some(file => file.path === 'cypress.config.ts'), false)
})

test('link-only generation requires captured evidence and isolates SDK tools from local project code', async t => {
  const root = directory(t)
  const live = session()
  let options
  const controller = new AiController({ home: root, createSession: async value => { options = value; return live } })
  await assert.rejects(controller.dispatch('ai_project_generate', { ...args, id: 'no-page', pageContext: null }), /探测/)
  const proposal = await controller.dispatch('ai_project_generate', { ...args, id: 'link', project: '/nonexistent-ignored' })
  assert.equal(options.includeProject, false)
  assert.equal(options.projectMode, true)
  assert.match(options.skillPath, /test-case-design/)
  assert.equal(proposal.sourceProject, '')
  assert.ok(live.disposed)
  controller.settings.save({ projectsDirectory: path.join(root, 'batches') })
  const saved = await controller.dispatch('ai_project_save', { projectId: proposal.projectId, projectName: 'from-link' })
  assert.equal(saved.projectPath, path.join(fs.realpathSync(root), 'batches/from-link'))
})

test('code generation reads selected source and repairs one incomplete final result', async t => {
  const root = directory(t)
  const live = session()
  let options
  let prompts = 0
  live.prompt = async () => { prompts++; live.messages.push({ role: 'assistant', stopReason: 'stop' }) }
  live.getLastAssistantText = () => prompts === 1 ? '{"summary":"待审阅","files":[]}' : JSON.stringify(draft)
  const controller = new AiController({ home: path.join(root, 'settings'), createSession: async value => { options = value; return live } })
  const generated = await controller.dispatch('ai_project_generate', { ...args, source: 'project', project: root, id: 'code' })
  assert.equal(options.includeProject, true)
  assert.equal(options.project, fs.realpathSync(root))
  assert.equal(generated.sourceProject, fs.realpathSync(root))
  assert.equal(prompts, 2)
})

test('selected automation specs and requirement text combine without reading unselected project code', async t => {
  const root = directory(t)
  const project = path.join(root, 'source')
  const specPath = path.join(project, 'cypress/e2e/existing.cy.js')
  fs.mkdirSync(path.dirname(specPath), { recursive: true })
  fs.writeFileSync(specPath, "it('existing case', () => cy.get('h1').should('exist'))")
  const live = session()
  let options
  let prompt
  live.prompt = async value => { prompt = value; live.messages.push({ role: 'assistant', stopReason: 'stop' }) }
  const controller = new AiController({ home: path.join(root, 'settings'), createSession: async value => { options = value; return live } })
  await controller.dispatch('ai_project_generate', { id: 'requirements-only', sources: ['tests', 'requirements'],
    project, instruction: '', requirementsText: '首页需要展示已发布问卷。', automationSpecs: ['cypress/e2e/existing.cy.js'] })
  assert.equal(options.includeProject, false)
  assert.match(prompt, /首页需要展示已发布问卷/)
  assert.match(prompt, /existing case/)
  assert.match(prompt, /existingAutomationTests/)
  assert.doesNotMatch(prompt, /页面探测的 Kitchen/)
  await assert.rejects(controller.dispatch('ai_project_generate', { id: 'missing-requirement', sources: ['requirements'], instruction: '', requirementsText: '' }), /需求文档/)
  await assert.rejects(controller.dispatch('ai_project_generate', { id: 'unsafe-spec', sources: ['tests'], project, instruction: '', automationSpecs: ['..\\outside.cy.js'] }), /规格|路径/)
})

test('long requirements reach the generation prompt intact and oversized body is explicitly rejected',async t=>{
  const root=directory(t),live=session()
  let prompt
  live.prompt=async value=>{prompt=value;live.messages.push({role:'assistant',stopReason:'stop'})}
  const controller=new AiController({home:path.join(root,'settings'),createSession:async()=>live})
  const requirementsText='需求正文'.repeat(90000)+'末尾验收条件'
  await controller.dispatch('ai_project_generate',{id:'long-requirements',sources:['requirements'],instruction:'根据所选依据生成 ttt 测试用例。',requirementsText})
  const payload=JSON.parse(prompt.slice(prompt.indexOf('\n')+1))
  assert.equal(payload.requirementsText,requirementsText)
  await assert.rejects(controller.dispatch('ai_project_generate',{id:'too-long-requirements',sources:['requirements'],instruction:'生成',requirementsText:'x'.repeat(500001)}),/单次处理上限.*不会截断/)
})

test('parser diagnostics are passed to a bounded repair prompt', async t => {
  const root = directory(t)
  const live = session()
  let prompt
  live.prompt = async value => { prompt = value; live.messages.push({ role: 'assistant', stopReason: 'stop' }) }
  const controller = new AiController({ home: path.join(root, 'settings'), createSession: async () => live })
  await controller.dispatch('ai_project_generate', { ...args, id: 'parser-repair', repairIssues: [
    { path: 'cypress/e2e/questionnaire.cy.js', error: '第 21 行：不支持的命令 within' },
  ] })
  assert.match(prompt, /不支持的命令 within/)
  assert.match(prompt, /修复所列问题/)
  await assert.rejects(controller.dispatch('ai_project_generate', { ...args, id: 'oversized-repair', repairIssues: [{ path: 'x'.repeat(501), error: 'bad' }] }), /问题格式无效/)
})

test('cancelling during project repair discards output and disposes the session', async t => {
  const root = directory(t)
  const live = session('bad JSON')
  let prompts = 0
  let repairing
  const started = new Promise(resolve => { repairing = resolve })
  live.prompt = async () => {
    if (++prompts === 2) { repairing(); await new Promise(() => {}) }
    live.messages.push({ role: 'assistant', stopReason: 'stop' })
  }
  const controller = new AiController({ home: root, createSession: async () => live })
  const generating = controller.dispatch('ai_project_generate', { ...args, id: 'cancel-repair' })
  const rejected = assert.rejects(generating, /取消/)
  await started
  await controller.dispatch('ai_cancel', { id: 'cancel-repair' })
  await rejected
  assert.equal(controller.projects.projects.size, 0)
  assert.ok(live.disposed)
})
