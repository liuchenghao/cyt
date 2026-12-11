import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

test('workspace navigation, streamed proposals, pause safety and runner counters', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await waitFor('document.querySelector(".bar select").options.length === 1')
    assert.equal(await js('document.querySelector(".workspace-nav .active").textContent'), '运行')
    await js(`document.querySelector('input[aria-label="项目目录"]').value = '/project'; __click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length === 1')

    await js(`__click('设置')`)
    await waitFor('document.querySelector(".settings-form").textContent.includes("API Key 已保存")')
    assert.equal(await js('document.querySelector("input[type=password]").value'), '')
    await js(`__click('保存设置')`)
    await waitFor('__calls.some(call => call.command === "ai_settings_save")')
    assert.equal(await js('"apiKey" in __calls.find(call => call.command === "ai_settings_save").args.settings'), false)
    assert.deepEqual(await js('__calls.find(call => call.command === "ai_settings_save").args.settings.skillPaths'), ['/skills'])

    await js(`__click('Skill 生成')`)
    await waitFor('document.querySelector(".workspace-view:not([hidden]) .ai-form select").options.length === 2')
    assert.equal(await js('document.querySelector(".workspace-view:not([hidden]) .ai-form select").value'), '/skills/SKILL.md', 'code-test-design is selected by default')
    await js(`{
      const root = document.querySelector('.workspace-view:not([hidden])');
      root.querySelector('textarea').value = '根据 Skill 覆盖首页';
      __submit(root);
    }`)
    await waitFor('!document.querySelector(".workspace-view:not([hidden]) .proposal").hidden')
    const output = await js('document.querySelector(".workspace-view:not([hidden]) .stream-output").textContent')
    for (const text of ['custom / configured-model', '读取文件：src/views/survey.vue', '正在整理最终提案', '正在分析 Skill…']) assert.ok(output.includes(text), output)
    assert.equal(await js('__calls.find(call => call.command === "ai_generate").args.request.skillPath'), '/skills/SKILL.md')
    assert.ok((await js('document.querySelector(".proposal-diff").textContent')).includes('+ it("case", () => cy.get(".new"))'))
    await js(`__click('应用用例修改')`)
    await waitFor('__calls.some(call => call.command === "ai_apply")')
    assert.equal(await js('__calls.some(call => call.command === "pause_run")'), false, 'idle apply does not pause')

    await js(`__click('运行', document.querySelector('.workspace-nav')); __click('运行', document.querySelector('.bar'))`)
    await waitFor('Boolean(window.__finishRun)')
    await js(`__runEvent('running')`)
    await waitFor('Boolean(document.querySelector(".case .ai-adjust"))')
    assert.equal(await js('document.querySelector(".case .ai-adjust").disabled'), false)
    await js(`__click('AI 调整')`)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), false)
    await js(`document.querySelector('.ai-drawer textarea').value = '将选择器更新为页面的新布局'; __submit(document.querySelector('.ai-drawer'))`)
    await waitFor('Boolean(window.__finishPause)')
    assert.equal(await js('__calls.some(call => call.command === "ai_adjust")'), false, 'AI adjustment waits for pause acknowledgement')
    await js('__finishPause()')
    await waitFor('__calls.some(call => call.command === "ai_adjust")')
    await waitFor('!document.querySelector(".ai-drawer .proposal").hidden')
    assert.equal(await js('__calls.find(call => call.command === "ai_adjust").args.request.test'), '首页 / case')
    assert.equal(await js('__calls.some(call => call.command === "resume_run")'), false, 'AI never auto-resumes tests')
    await js(`__click('应用用例修改', document.querySelector('.ai-drawer'))`)
    await waitFor('__calls.filter(call => call.command === "ai_apply").length === 2')
    await js(`__click('执行页面调整', document.querySelector('.ai-drawer'))`)
    await waitFor('__calls.some(call => call.command === "ai_page_apply")')
    assert.equal(await js('__calls.find(call => call.command === "ai_page_apply").args.script'), 'document.body.dataset.adjusted = "yes"')
    await js(`__click('继续运行', document.querySelector('.ai-drawer'))`)
    await waitFor('__calls.some(call => call.command === "resume_run")')
    await js(`__click('关闭'); __runEvent('passed'); __runEvent('passed')`)
    assert.equal(await js('document.querySelector(".metric b").textContent'), '1', 'duplicate events do not inflate counters')
    await js(`__finishRun({passed: 1, failed: 0, tests: [], cancelled: false})`)
    await waitFor('document.querySelector(".status").textContent === "已通过"')

    // Invalid parser output remains reviewable but can never be applied from the UI.
    await js(`__click('Skill 生成'); __proposal.validation = {ok: false, error: '不支持的命令'};
      __submit(document.querySelector('.workspace-view:not([hidden])'))`)
    await waitFor('document.querySelector(".workspace-view:not([hidden]) .proposal .bad")?.textContent.includes("不支持的命令")')
    assert.equal(await js(`[...document.querySelectorAll('.workspace-view:not([hidden]) .proposal button')].find(node => node.textContent === '应用用例修改').disabled`), true)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})

test('AI cancellation discards the returned proposal', { timeout: 20000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await waitFor('document.querySelector(".bar select").options.length === 1')
    await js(`document.querySelector('input[aria-label="项目目录"]').value = '/project'; __click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length === 1')
    await js(`__click('Skill 生成')`)
    await waitFor('document.querySelector(".workspace-view:not([hidden]) .ai-form select").options.length === 2')
    await js(`{
      const root = document.querySelector('.workspace-view:not([hidden])');
      root.querySelector('select').value = '/skills/SKILL.md';
      root.querySelector('textarea').value = '生成测试';
      __holdAi = true;
      __submit(root);
    }`)
    await waitFor('Boolean(window.__finishAi)')
    await js(`__click('取消 AI')`)
    await waitFor('__calls.some(call => call.command === "ai_cancel")')
    await waitFor('document.querySelector(".workspace-view:not([hidden]) .form-notice").textContent.includes("已取消")')
    assert.equal(await js('document.querySelector(".workspace-view:not([hidden]) .proposal").hidden'), true)
    assert.equal(await js('__calls.find(call => call.command === "ai_cancel").args.id === __calls.find(call => call.command === "ai_generate").args.request.id'), true)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
