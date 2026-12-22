import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { AiController } from '../../ai/controller.mjs'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

async function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ttt-config-ui-')))
  let server, browser
  const releases = []
  t.after(async () => {
    for (const release of releases) release()
    if (browser) await browser.close()
    if (server) await new Promise(resolve => server.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  })
  const controller = new AiController({ home: path.join(root, 'home'), scheduleFeedback: false })
  await controller.dispatch('ai_settings_save', { settings: { provider: 'openai', model: 'base-model', apiKey: 'never-show-this', skillPaths: [], projectsDirectory: root } })
  const pkg = { format: 'ttt.config-package', schemaVersion: 1, id: 'ui-rules', version: '1.0.0', name: '界面规则', settings: { model: 'package-model' }, prompts: { generation: '<script>window.__injected=true</script>中文规则' }, runnerRules: ['保留断言'], skills: [], plugins: [{ id: 'smoke', version: '1.0.0', name: '冒烟插件', description: '仅提供设计规则', prompts: { generation: '冒烟覆盖' } }] }
  const file = path.join(root, 'rules.json'); fs.writeFileSync(file, JSON.stringify(pkg))
  const commands = [], holds = new Map()
  function hold(command) {
    let release, arrive
    const waiting = new Promise(resolve => { release = resolve })
    const arrived = new Promise(resolve => { arrive = resolve })
    releases.push(release)
    holds.set(command, { waiting, arrive })
    return { release, arrived }
  }
  server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'content-type')
    if (req.method === 'OPTIONS') { res.end(); return }
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', async () => {
      try {
        const { command, args } = JSON.parse(body); commands.push({ command, args })
        const data = await controller.dispatch(command, args)
        const gate = holds.get(command)
        if (gate) { holds.delete(command); gate.arrive(); await gate.waiting }
        res.end(JSON.stringify({ ok: true, data }))
      } catch (error) { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: error.message })) }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const script = fixture + `
  (()=>{
    const original = window.fetch.bind(window);
    window.fetch = async (url, options) => {
      if (String(url).startsWith('http://127.0.0.1:14721/call')) {
        const {command} = JSON.parse(options.body);
        if (command.startsWith('ai_config_') || command.startsWith('ai_settings_') || command === 'ai_skills')
          return original('http://127.0.0.1:${server.address().port}', options);
      }
      return original(url, options);
    };
  })();`
  browser = await openBrowser(script)
  const js = browser.evaluate, wait = browser.waitFor
  await js(`__click('设置')`)
  await wait('document.querySelector(".settings-form").textContent.includes("API Key 已保存")')
  return { root, controller, file, pkg, commands, browser, js, wait, hold }
}

test('settings config review uses the real service: inert import, confirm, plugins, versions, export and rollback', { timeout: 45000 }, async t => {
  const f = await setup(t), { js, wait } = f
  await js(`document.querySelector('.config-packages input').value=${JSON.stringify(f.file)}; __click('预览配置包')`)
  await wait('!document.querySelector(".config-package-review").hidden')
  assert.equal(f.controller.configPackages.list().active, null)
  assert.equal(await js('window.__injected === undefined'), true)
  assert.ok((await js('document.querySelector(".config-package-review .proposal-diff").textContent')).includes('+'))
  assert.equal(await js('document.querySelector(".config-package-review textarea").readOnly'), true)
  await js(`window.confirm=()=>false; __click('确认启用配置包')`)
  assert.equal(f.commands.some(item => item.command === 'ai_config_package_install'), false)
  await js(`window.confirm=()=>true; __click('确认启用配置包')`)
  await wait('document.querySelector(".config-package-status").textContent.includes("ui-rules@1.0.0")')
  await wait('document.querySelector(".settings-form input[placeholder^=模型]").disabled')
  assert.equal(await js('document.querySelector(".settings-form input[placeholder^=模型]").value'), 'package-model')
  assert.equal(await js('document.querySelector(".settings-form input[type=password]").value'), '')
  assert.equal(await js('document.querySelector(".settings-view").textContent.includes("never-show-this")'), false)
  assert.equal(await js('window.__injected === undefined'), true)
  await js(`__click('停用插件')`)
  await wait('document.querySelector(".config-plugin-list").textContent.includes("已停用") && [...document.querySelectorAll(".config-packages button")].some(button=>button.textContent === "回滚配置" && !button.disabled)')
  assert.equal(f.controller.configPackages.runtime().prompts.generation.includes('冒烟覆盖'), false)
  await js(`__click('回滚配置')`)
  await wait('document.querySelector(".config-plugin-list").textContent.includes("已启用") && [...document.querySelectorAll(".config-packages button")].some(button=>button.textContent === "导出配置包" && !button.disabled)')
  await js(`__click('导出配置包')`)
  await wait('!document.querySelector(".config-packages textarea[aria-label=导出配置包内容]").closest("label").hidden')
  const exported = await js('document.querySelector("textarea[aria-label=导出配置包内容]").value')
  assert.equal(JSON.parse(exported).id, 'ui-rules')
  assert.equal(exported.includes('never-show-this'), false)
  assert.equal(exported.includes(f.root), false)
  await js(`__click('停用配置包')`)
  await wait('document.querySelector(".settings-form input[placeholder^=模型]").value === "base-model"')
  assert.equal(f.controller.configPackages.list().active, null)
  await js(`__click('审阅此版本')`)
  await wait('!document.querySelector(".config-package-review").hidden')
  assert.equal(f.controller.configPackages.list().active, null)
  await js(`__click('确认启用配置包')`)
  await wait('document.querySelector(".config-package-status").textContent.includes("ui-rules@1.0.0")')
  assert.equal(f.controller.settings.read().model, 'base-model')
  assert.deepEqual(f.browser.exceptions, [])
})

test('package switching locks settings throughout delayed mutation and refresh responses', { timeout: 45000 }, async t => {
  const f = await setup(t), { js, wait } = f
  await js(`document.querySelector('.config-packages input').value=${JSON.stringify(f.file)}; __click('预览配置包')`)
  await wait('!document.querySelector(".config-package-review").hidden')
  const install = f.hold('ai_config_package_install'), refresh = f.hold('ai_settings_get')
  await js(`__click('确认启用配置包')`)
  await install.arrived
  assert.equal(await js('[...document.querySelectorAll(".settings-form input, .settings-form textarea, .settings-form select, .settings-form button")].every(input=>input.disabled)'), true)
  install.release()
  await refresh.arrived
  assert.equal(await js('[...document.querySelectorAll(".settings-form input, .settings-form textarea, .settings-form select, .settings-form button")].every(input=>input.disabled)'), true)
  await js(`document.querySelector('.settings-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))`)
  assert.equal(f.commands.filter(item => item.command === 'ai_settings_save').length, 0)
  refresh.release()
  await wait('document.querySelector(".settings-form input[placeholder^=模型]").value === "package-model" && !document.querySelector(".settings-form input[type=password]").disabled')
  assert.equal(f.controller.settings.read().model, 'base-model')
  assert.deepEqual(f.browser.exceptions, [])
})

test('settings blocks credential rerouting and preserves dirty settings until saved', { timeout: 45000 }, async t => {
  const f = await setup(t), { js, wait } = f
  f.pkg.settings = { provider: 'custom', model: 'endpoint-model', baseUrl: 'https://reviewed.example/v1' }
  fs.writeFileSync(f.file, JSON.stringify(f.pkg))
  await js(`document.querySelector('.config-packages input').value=${JSON.stringify(f.file)}; __click('预览配置包')`)
  await wait('!document.querySelector(".config-package-review").hidden')
  await js(`__click('确认启用配置包')`)
  await wait('document.querySelector(".config-packages .form-notice").textContent.includes("单独确认")')
  assert.equal(f.commands.some(item => item.command === 'ai_config_package_install'), false)
  await js(`document.querySelector('.config-package-review input[type=checkbox]').click();
    const input=document.querySelector('.settings-form input[placeholder="模型 ID"]');input.value='draft-model';input.dispatchEvent(new Event('input',{bubbles:true}));
    __click('确认启用配置包')`)
  await wait('document.querySelector(".config-packages .form-notice").textContent.includes("未保存")')
  assert.equal(f.controller.configPackages.list().active, null)
  assert.equal(await js('document.querySelector(".settings-form input[placeholder^=模型]").value'), 'draft-model')
  await js(`__click('保存设置')`)
  await wait('document.querySelector(".settings-form .form-notice").textContent.includes("设置已保存")')
  await js(`__click('确认启用配置包')`)
  await wait('document.querySelector(".config-packages .form-notice").textContent.includes("重新审阅")')
  assert.equal(f.controller.configPackages.list().active, null)
  await js(`__click('预览配置包')`)
  await wait('document.querySelector(".config-packages .form-notice").textContent.includes("请核对")')
  await js(`document.querySelector('.config-package-review input[type=checkbox]').click(); __click('确认启用配置包')`)
  await wait('document.querySelector(".config-package-status").textContent.includes("ui-rules@1.0.0")')
  await wait('document.querySelector(".settings-form input[placeholder^=模型]").value === "endpoint-model"')
  const saved = f.controller.settings.read()
  assert.equal(saved.model, 'draft-model')
  assert.equal(saved.baseUrl, '')
  assert.equal(saved.apiKey, 'never-show-this')
  await js(`__click('保存设置')`)
  await wait('document.querySelector(".settings-form .form-notice").textContent.includes("设置已保存")')
  assert.equal(f.controller.settings.read().model, 'draft-model', 'managed fields must not silently overwrite the base setting')
  assert.equal(f.controller.settings.read().provider, 'openai')
  assert.equal(f.controller.settings.read().baseUrl, '')
  assert.deepEqual(f.browser.exceptions, [])
})
