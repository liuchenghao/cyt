import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ConfigPackageStore, validateConfigPackage } from './config-packages.mjs'
import { AiController } from './controller.mjs'
import { discoverSkills } from './files.mjs'
import { configurationGuidance, projectPrompt, proposalPrompt } from './pi-session.mjs'

const skill = '---\nname: package-skill\ndescription: 配置包测试\n---\n保留明确断言。'
function pkg(version = '1.0.0') {
  return { format: 'ttt.config-package', schemaVersion: 1, id: 'team-rules', version, name: '团队测试规则', settings: { model: 'package-model', maxOutputTokens: 8192 }, prompts: { system: '使用简洁中文。', generation: '优先覆盖关键路径。', feedback: '先说明风险。' }, runnerRules: ['使用静态 Cypress 子集，不削弱断言。'], skills: [{ id: 'package-skill', content: skill }], plugins: [{ id: 'smoke', version: '1.0.0', name: '冒烟设计', prompts: { generation: '先设计冒烟用例。' }, runnerRules: ['保持业务断言。'], skills: [{ id: 'smoke-skill', content: skill.replace('package-skill', 'smoke-skill') }] }] }
}
function fixture(t, options) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ttt-config-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = new ConfigPackageStore(path.join(root, 'home'), options)
  const file = path.join(root, 'config.json')
  const preview = (value = pkg()) => { fs.writeFileSync(file, JSON.stringify(value)); return store.preview(file) }
  const install = (value = pkg(), allow = false) => { const review = preview(value); return store.install(review.reviewId, review.sha256, allow) }
  return { root, store, file, preview, install }
}

test('documented sample package validates without granting an API endpoint or executable plugin', () => {
  const sample = JSON.parse(fs.readFileSync(new URL('../examples/config-packages/team-smoke.json', import.meta.url), 'utf8'))
  const validated = validateConfigPackage(sample)
  assert.equal(validated.plugins.length, 1)
  assert.equal(validated.skills.length, 1)
  assert.equal('baseUrl' in validated.settings, false)
  assert.equal('entry' in validated.plugins[0], false)
})

test('config format rejects execution, private fields, invalid paths, versions and oversized context', () => {
  assert.equal(validateConfigPackage(pkg()).schemaVersion, 1)
  const bad = [
    { ...pkg(), entry: 'plugin.js' }, { ...pkg(), schemaVersion: 2 }, { ...pkg(), id: '../escape' }, { ...pkg(), id: 'con' }, { ...pkg(), version: 1 },
    { ...pkg(), settings: { apiKey: 'secret' } }, { ...pkg(), settings: { skillPaths: ['/private'] } }, { ...pkg(), settings: { projectsDirectory: '/private' } },
    { ...pkg(), settings: { baseUrl: 'https://user:pass@api.example/v1' } }, { ...pkg(), settings: { baseUrl: 'https://api.example/v1?token=secret' } }, { ...pkg(), settings: { baseUrl: 'file:///tmp/model' } },
    { ...pkg(), settings: { maxOutputTokens: 255 } }, { ...pkg(), settings: { maxTokensField: 'arbitrary' } },
    { ...pkg(), plugins: [{ ...pkg().plugins[0], command: 'rm -rf /' }] }, { ...pkg(), plugins: [pkg().plugins[0], pkg().plugins[0]] },
    { ...pkg(), skills: [{ id: 'nul.txt', content: skill }] }, { ...pkg(), skills: [{ id: 'skill', content: 'no frontmatter' }] }, { ...pkg(), skills: [pkg().skills[0], pkg().skills[0]] },
    { ...pkg(), runnerRules: [null] }, { ...pkg(), prompts: { toolPermissions: 'shell' } }, { ...pkg(), name: 'x'.repeat(101) },
    { ...pkg(), plugins: Array.from({ length: 31 }, (_, i) => ({ id: `p${i}`, version: '1.0.0', name: 'p' })) },
    { ...pkg(), plugins: Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, version: '1.0.0', name: 'p', prompts: { system: 'x'.repeat(12000) } })) },
  ]
  for (const value of bad) assert.throws(() => validateConfigPackage(value), Error)
})

test('preview is inert and installs only the exact reviewed snapshot; review is one-use', t => {
  const f = fixture(t)
  const preview = f.preview()
  assert.equal(f.store.list().active, null)
  assert.equal(f.store.installed().length, 0)
  assert.deepEqual(preview.diff, ['settings', 'prompts', 'runnerRules', 'skills', 'plugins'])
  assert.equal(preview.sha256.length, 64)
  assert.throws(() => f.store.install('invented', preview.sha256), /审阅/)
  assert.throws(() => f.store.install(preview.reviewId, 'bad'), /审阅/)
  preview.package.settings.model = 'tampered-response-object'
  fs.writeFileSync(f.file, JSON.stringify({ ...pkg(), settings: { model: 'tampered-after-preview' } }))
  const result = f.store.install(preview.reviewId, preview.sha256)
  assert.equal(result.active.version, '1.0.0')
  assert.equal(f.store.runtime().settings.model, 'package-model')
  assert.throws(() => f.store.install(preview.reviewId, preview.sha256), /审阅/)
  assert.equal(fs.statSync(f.store.stateFile).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.join(f.store.packages, 'team-rules/1.0.0/package.json')).mode & 0o777, 0o600)
})

test('immutable versions, restart, plugin toggles, multi-step rollback and defaults', t => {
  const f = fixture(t)
  f.install()
  const first = f.store.runtime()
  assert.equal(first.skillPaths.length, 2)
  assert.ok(first.prompts.generation.includes('先设计冒烟用例。'))
  assert.equal(first.runnerRules.length, 2)
  const exported = f.store.exportActive()
  f.store.togglePlugin('smoke', false)
  assert.equal(f.store.runtime().skillPaths.length, 1)
  assert.equal(f.store.runtime().prompts.generation.includes('先设计冒烟用例。'), false)
  const restarted = new ConfigPackageStore(path.join(f.root, 'home'))
  assert.equal(restarted.list().active.plugins[0].enabled, false)
  assert.equal(restarted.exportActive(), exported, 'export is the immutable package, not local plugin switches')
  restarted.rollback()
  assert.equal(restarted.list().active.plugins[0].enabled, true)
  assert.throws(() => f.store.togglePlugin('unknown', true), /不属于/)
  assert.throws(() => f.store.togglePlugin('smoke', 'true'), /无效/)
  const changed = { ...pkg(), settings: { model: 'other' } }
  assert.throws(() => f.install(changed), /提高版本号/)
  assert.equal(f.store.runtime().settings.model, 'package-model')
  f.install({ ...changed, version: '2.0.0' })
  assert.equal(f.store.list().installed.length, 2)
  f.store.rollback()
  assert.equal(f.store.list().active.version, '1.0.0')
  f.store.rollback()
  assert.equal(f.store.list().active, null)
  assert.deepEqual(f.store.runtime().skillPaths, [])
  assert.throws(() => f.store.rollback(), /没有/)
  const review = f.store.reviewInstalled('team-rules', '2.0.0')
  f.store.install(review.reviewId, review.sha256)
  f.store.disable()
  assert.equal(f.store.list().active, null)
  f.store.rollback()
  assert.equal(f.store.list().active.version, '2.0.0')
})

test('endpoint routing requires a separate grant and review expires on configuration or base-setting changes', t => {
  let settings = { provider: 'openai', baseUrl: 'https://trusted.example/v1', apiKey: 'private-key' }
  const f = fixture(t, { settings: () => settings, secrets: () => [settings.apiKey] })
  const value = { ...pkg(), settings: { provider: 'custom', baseUrl: 'https://new.example/v1', model: 'new' } }
  const review = f.preview(value)
  assert.equal(review.changesCredentialRoute, true)
  assert.equal(JSON.stringify(review).includes('private-key'), false)
  assert.throws(() => f.store.install(review.reviewId, review.sha256), /单独确认/)
  f.store.install(review.reviewId, review.sha256, true)
  const pending = f.preview(pkg('2.0.0'))
  f.store.togglePlugin('smoke', false)
  assert.throws(() => f.store.install(pending.reviewId, pending.sha256, true), /审阅/)
  const next = f.preview(pkg('2.0.0'))
  settings = { ...settings, model: 'manual-edit' }
  assert.throws(() => f.store.install(next.reviewId, next.sha256, true), /重新审阅/)
  assert.throws(() => f.preview({ ...pkg(), description: 'private-key' }), /凭据/)
})

test('symlinks, UTF-8 failures, large files and local corruption never become active code', t => {
  const f = fixture(t)
  const alias = path.join(f.root, 'alias.json')
  f.preview(); fs.symlinkSync(f.file, alias)
  assert.throws(() => f.store.preview(alias), /Symlink/)
  assert.throws(() => f.store.preview('config.json'), /绝对路径/)
  fs.writeFileSync(f.file, Buffer.from([0xff, 0xfe]))
  assert.throws(() => f.store.preview(f.file), Error)
  fs.writeFileSync(f.file, 'x'.repeat(1024 * 1024 + 1))
  assert.throws(() => f.store.preview(f.file), /limit/)
  f.install()
  const folder = path.join(f.store.packages, 'team-rules/1.0.0/skills/package-skill')
  fs.rmSync(folder, { recursive: true }); fs.symlinkSync(f.root, folder)
  assert.deepEqual(f.store.runtime().settings, {})
  assert.ok(f.store.runtime().error)
  assert.equal(fs.existsSync(path.join(f.root, 'SKILL.md')), false)
  fs.unlinkSync(folder)
  fs.writeFileSync(path.join(f.store.packages, 'team-rules/1.0.0/package.json'), '{}')
  assert.equal(f.store.list().active, null)
  assert.ok(f.store.list().error)
  assert.equal(f.store.disable().active, null)
  fs.writeFileSync(f.store.stateFile, '{bad json')
  assert.ok(f.store.list().error)
  assert.deepEqual(f.store.runtime().settings, {})
  assert.equal(f.store.disable().canRollback, false)
})

test('controller protects secrets and base settings; packages affect AI prompt, model and discovered skills', async t => {
  const f = fixture(t)
  const project = path.join(f.root, 'project'); fs.mkdirSync(path.join(project, 'cypress/e2e'), { recursive: true })
  const source = 'describe("home",()=>{it("title",()=>{cy.get("h1").should("exist")})})'
  fs.writeFileSync(path.join(project, 'cypress/e2e/home.cy.js'), source)
  let captured, prompt
  const session = { messages: [], subscribe: () => () => {}, async prompt(value) { prompt = value }, getLastAssistantText: () => JSON.stringify({ summary: 'checked', specPath: 'cypress/e2e/home.cy.js', updated: source, pageScript: '' }), dispose() {} }
  const controller = new AiController({ home: path.join(f.root, 'controller-home'), scheduleFeedback: false, createSession: async options => { captured = options; return session } })
  await controller.dispatch('ai_settings_save', { settings: { provider: 'openai', model: 'base-model', apiKey: 'do-not-export', skillPaths: [], projectsDirectory: project } })
  const before = fs.readFileSync(path.join(controller.settings.home, 'settings.json'), 'utf8')
  fs.writeFileSync(f.file, JSON.stringify(pkg()))
  const review = await controller.dispatch('ai_config_package_preview', { path: f.file })
  await controller.dispatch('ai_config_package_install', { reviewId: review.reviewId, sha256: review.sha256, package: { model: 'ignored' } })
  const publicSettings = await controller.dispatch('ai_settings_get')
  assert.equal('apiKey' in publicSettings, false)
  assert.equal(JSON.stringify(publicSettings).includes('do-not-export'), false)
  assert.equal(publicSettings.hasApiKey, true)
  assert.equal(publicSettings.model, 'package-model')
  assert.deepEqual(publicSettings.skillPaths, [])
  const exported = await controller.dispatch('ai_config_package_export')
  assert.equal(exported.content.includes('do-not-export'), false)
  assert.equal(exported.content.includes(project), false)
  const found = await controller.dispatch('ai_skills', { project })
  assert.ok(found.some(item => item.name === 'package-skill'))
  assert.ok(found.some(item => item.name === 'smoke-skill'))
  await controller.dispatch('ai_adjust', { id: 'config-test', project, spec: 'cypress/e2e/home.cy.js', instruction: '核对标题', skillPath: null })
  assert.equal(captured.settings.model, 'package-model')
  assert.equal(captured.settings.apiKey, 'do-not-export')
  assert.match(prompt, /使用简洁中文/)
  assert.match(prompt, /先设计冒烟用例/)
  assert.match(prompt, /静态 Cypress 子集/)
  await controller.dispatch('ai_config_plugin_toggle', { pluginId: 'smoke', enabled: false })
  assert.equal((await controller.dispatch('ai_skills', { project })).some(item => item.name === 'smoke-skill'), false)
  await controller.dispatch('ai_config_package_disable')
  assert.equal((await controller.dispatch('ai_settings_get')).model, 'base-model')
  assert.equal(fs.readFileSync(path.join(controller.settings.home, 'settings.json'), 'utf8'), before)
  assert.equal(fs.readFileSync(path.join(project, 'cypress/e2e/home.cy.js'), 'utf8'), source)
  assert.equal((await controller.dispatch('ai_config_package_export')).content.includes('do-not-export'), false)
})

test('all config mutations are refused while host or AI is busy', async t => {
  const f = fixture(t)
  const controller = new AiController({ home: path.join(f.root, 'busy-home'), scheduleFeedback: false })
  const mutations = ['ai_settings_save', 'ai_config_package_install', 'ai_config_package_disable', 'ai_config_package_rollback', 'ai_config_plugin_toggle']
  controller.active.set('busy', {})
  for (const command of mutations) await assert.rejects(controller.dispatch(command), /正在运行/)
  controller.active.clear()
  await controller.dispatch('ai_workflow_host_state', { busy: true })
  for (const command of mutations) await assert.rejects(controller.dispatch(command), /正在运行/)
  assert.equal((await controller.dispatch('ai_config_package_list')).active, null)
  await controller.dispatch('ai_workflow_host_state', { busy: false })
})

test('decoded escaped credentials cannot enter preview, installed records or export', t => {
  for (const secret of ['abc"def', 'abc\\def', 'first\nsecond']) {
    const f = fixture(t, { secrets: () => [secret] })
    assert.throws(() => f.preview({ ...pkg(), description: secret }), /凭据/)
    assert.throws(() => f.preview({ ...pkg(), prompts: { generation: secret } }), /凭据/)
    assert.throws(() => f.preview({ ...pkg(), skills: [{ id: 'secret-skill', content: skill + secret }] }), /凭据/)
    assert.throws(() => f.store.exportActive({ model: secret }), /凭据/)
  }
})

test('only declared Skill files are discovered, extra on-disk Skills remain unreviewed and unloaded', t => {
  const f = fixture(t); f.install()
  const directory = path.join(f.store.packages, 'team-rules/1.0.0/skills/unreviewed')
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, 'SKILL.md'), skill.replace('package-skill', 'unreviewed-skill'))
  const runtime = f.store.runtime()
  assert.ok(runtime.skillPaths.every(file => path.basename(file) === 'SKILL.md'))
  assert.equal(discoverSkills(f.root, runtime.skillPaths).some(item => item.name === 'unreviewed-skill'), false)
  fs.writeFileSync(runtime.skillPaths[0], skill.replace('保留明确断言', 'unreviewed change'))
  f.store.runtime()
  assert.equal(fs.readFileSync(runtime.skillPaths[0], 'utf8'), skill)
  assert.equal(f.store.readInstalled('team-rules', '1.0.0').skills[0].content, skill)
})

test('UTF-8 BOM from Windows is accepted, Skill byte limits are enforced', t => {
  const f = fixture(t)
  fs.writeFileSync(f.file, '\uFEFF' + JSON.stringify(pkg()))
  assert.equal(f.store.preview(f.file).package.id, 'team-rules')
  assert.throws(() => validateConfigPackage({ ...pkg(), skills: [{ id: 'large', content: skill + '中'.repeat(50000) }] }), /128 KiB/)
})

test('generation and feedback guidance is phase-specific data rather than executable extensions', t => {
  const f = fixture(t); f.install()
  const runtime = f.store.runtime(), settings = { configPrompts: runtime.prompts, configRunnerRules: runtime.runnerRules }
  const file = runtime.skillPaths[0]
  const project = projectPrompt({ instruction: '生成' }, { path: file }, settings)
  const proposal = proposalPrompt('ai_adjust', {}, { relative: 'cypress/e2e/home.cy.js', original: '' }, null, settings)
  assert.match(project, /先设计冒烟用例/)
  assert.match(proposal, /使用简洁中文/)
  assert.equal(project.includes('先说明风险'), false)
  assert.deepEqual(configurationGuidance(settings, 'feedback').prompt, ['先说明风险。'])
})
