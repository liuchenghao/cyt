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
    await waitFor('document.querySelector(".legacy-generator .ai-form select").options.length === 2')
    assert.equal(await js('document.querySelector(".legacy-generator .ai-form select").value'), '/skills/SKILL.md', 'code-test-design is selected by default')
    await js(`{
      const root = document.querySelector('.legacy-generator');
      root.open = true;
      root.querySelector('textarea').value = '根据 Skill 覆盖首页';
      __submit(root);
    }`)
    await waitFor('!document.querySelector(".legacy-generator .proposal").hidden')
    const output = await js('document.querySelector(".legacy-generator .stream-output").textContent')
    for (const text of ['custom / configured-model', '读取文件：src/views/survey.vue', '正在整理最终提案', '正在分析 Skill…']) assert.ok(output.includes(text), output)
    assert.equal(await js('__calls.find(call => call.command === "ai_generate").args.request.skillPath'), '/skills/SKILL.md')
    assert.ok((await js('document.querySelector(".proposal-diff").textContent')).includes('+ it("case", () => cy.get(".new"))'))
    await js(`__click('应用用例修改')`)
    await waitFor('__calls.some(call => call.command === "ai_apply")')
    assert.equal(await js('__calls.some(call => call.command === "pause_run")'), false, 'idle apply does not pause')

    await js(`__click('运行', document.querySelector('.workspace-nav')); __click('运行', document.querySelector('.bar'))`)
    await waitFor('Boolean(window.__finishRun)')
    await js(`__runEvent('running'); __commandEvent('running'); __commandEvent('passed');
      __runEvent('running'); __commandEvent('running'); __commandEvent('passed')`)
    await waitFor('Boolean(document.querySelector(".case .ai-adjust"))')
    assert.equal(await js('document.querySelector(".case .ai-adjust").disabled'), false)
    assert.equal(await js('document.querySelector(".side .step-runs") === null'), true, 'no separate run list in the sidebar')
    assert.equal(await js('document.querySelectorAll(".log .run").length'), 2, 'case and command rows each have a run button')
    assert.equal(await js('document.querySelector(".cmd .run").disabled'), true, 'new command buttons are disabled while running')
    assert.equal(await js(`[...document.querySelectorAll('.case, .cmd')].every(row => {
      const run = row.querySelector('.run').getBoundingClientRect();
      const line = row.querySelector('.line').getBoundingClientRect();
      return run.width > 0 && run.right <= line.left && run.top >= row.getBoundingClientRect().top;
    })`), true, 'run buttons appear to the left of the text within each row')
    await js(`__click('AI 调整')`)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), false)
    assert.equal(await js('document.querySelector(".ai-drawer .ai-form select") === null'), true, 'adjustment does not ask for a Skill')
    await js(`{
      const drawer = document.querySelector('.ai-drawer');
      drawer.querySelector('[aria-label="用例说明"]').value = '根据新页面布局检查标题';
      const step = drawer.querySelector('.adjust-step');
      step.querySelector('input[type=checkbox]').checked = true;
      step.querySelector('textarea').value = '更新标题选择器';
      __submit(drawer);
    }`)
    await waitFor('Boolean(window.__finishPause)')
    assert.equal(await js('__calls.some(call => call.command === "ai_adjust")'), false, 'AI adjustment waits for pause acknowledgement')
    await js('__finishPause()')
    await waitFor('__calls.some(call => call.command === "ai_adjust")')
    await waitFor('!document.querySelector(".ai-drawer .proposal").hidden')
    assert.equal(await js('__calls.find(call => call.command === "ai_adjust").args.request.test'), '首页 / case')
    assert.equal(await js('__calls.find(call => call.command === "ai_adjust").args.request.skillPath'), null)
    assert.equal(await js('__calls.find(call => call.command === "ai_adjust").args.request.caseDescription'), '根据新页面布局检查标题')
    assert.deepEqual(await js('__calls.find(call => call.command === "ai_adjust").args.request.steps'), [{index: 1, command: 'get ".old"', description: '更新标题选择器'}])
    assert.equal(await js('__calls.some(call => call.command === "resume_run")'), false, 'AI never auto-resumes tests')
    await js(`__click('叠加调整（不改源文件）', document.querySelector('.ai-drawer'))`)
    await waitFor('document.querySelector(".ai-drawer .proposal").textContent.includes("源规格文件未修改")')
    assert.equal(await js('__calls.filter(call => call.command === "ai_apply").length'), 1, 'adjustment never calls source-file apply')
    const firstOverride = await js('window.__proposal.updated')
    await js(`__proposal = {...__proposal, proposalId: 'proposal-2', original: __proposal.updated,
      updated: 'it("case", () => cy.get(".newer"))'}; __submit(document.querySelector('.ai-drawer'))`)
    await waitFor('__calls.filter(call => call.command === "ai_adjust").length === 2')
    await waitFor('document.querySelector(".ai-drawer .proposal-diff").textContent.includes(".newer")')
    assert.equal(await js('__calls.filter(call => call.command === "ai_adjust")[1].args.request.sourceOverride'), firstOverride)
    await js(`__click('叠加调整（不改源文件）', document.querySelector('.ai-drawer'))`)
    await waitFor('document.querySelector(".ai-drawer .proposal").textContent.includes("源规格文件未修改")')
    await js(`__click('执行页面调整', document.querySelector('.ai-drawer'))`)
    await waitFor('__calls.some(call => call.command === "ai_page_apply")')
    assert.equal(await js('__calls.find(call => call.command === "ai_page_apply").args.script'), 'document.body.dataset.adjusted = "yes"')
    await js(`__click('继续运行', document.querySelector('.ai-drawer'))`)
    await waitFor('__calls.some(call => call.command === "resume_run")')
    await js(`__click('关闭'); __commandEvent('passed', 'step-2', 'should "exist"'); __runEvent('passed'); __runEvent('passed')`)
    assert.equal(await js('document.querySelector(".metric b").textContent'), '1', 'duplicate events do not inflate counters')
    await js(`__finishRun({passed: 1, failed: 0, tests: [], cancelled: false})`)
    await waitFor('document.querySelector(".status").textContent === "已通过"')
    await js(`__click('运行', document.querySelector('.cmd'))`)
    await waitFor('__calls.filter(call => call.command === "run_specs").length === 2')
    assert.equal(await js('__calls.filter(call => call.command === "run_specs")[1].args.request.untilCommand'), 1)
    assert.equal(await js('__calls.filter(call => call.command === "run_specs")[1].args.request.overrides["cypress/e2e/home.cy.js"]'), await js('window.__proposal.updated'))
    await js(`__runEvent('running'); __commandEvent('running', 'rerun-1', 'get ".newer"'); __commandEvent('passed', 'rerun-1', 'get ".newer"')`)
    assert.equal(await js('document.querySelectorAll(".cmd").length'), 2, 'running one step keeps later steps available')
    await js(`__finishRun({passed: 0, failed: 0, tests: [], cancelled: false})`)
    await waitFor('document.querySelector(".status").textContent === "已停下"')
    await js(`__click('AI 调整', document.querySelector('.case')); __click('返回原用例', document.querySelector('.ai-drawer'))`)
    await js(`__click('运行', document.querySelector('.case'))`)
    await waitFor('__calls.filter(call => call.command === "run_specs").length === 3')
    assert.equal(await js('__calls.filter(call => call.command === "run_specs")[2].args.request.untilCommand'), 0, 'case row runs the complete case')
    assert.deepEqual(await js('__calls.filter(call => call.command === "run_specs")[2].args.request.overrides'), {})
    await js(`__finishRun({passed: 0, failed: 0, tests: [], cancelled: false})`)
    await waitFor('document.querySelector(".status").textContent === "已停下"')

    // Invalid parser output remains reviewable but can never be applied from the UI.
    await js(`__click('Skill 生成'); __proposal.validation = {ok: false, error: '不支持的命令'};
      __submit(document.querySelector('.legacy-generator'))`)
    await waitFor('document.querySelector(".legacy-generator .proposal .bad")?.textContent.includes("不支持的命令")')
    assert.equal(await js(`[...document.querySelectorAll('.legacy-generator .proposal button')].find(node => node.textContent === '应用用例修改').disabled`), true)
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
    await waitFor('document.querySelector(".legacy-generator .ai-form select").options.length === 2')
    await js(`{
      const root = document.querySelector('.legacy-generator');
      root.open = true;
      root.querySelector('select').value = '/skills/SKILL.md';
      root.querySelector('textarea').value = '生成测试';
      __holdAi = true;
      __submit(root);
    }`)
    await waitFor('Boolean(window.__finishAi)')
    await js(`__click('取消 AI', document.querySelector('.legacy-generator'))`)
    await waitFor('__calls.some(call => call.command === "ai_cancel")')
    await waitFor('document.querySelector(".legacy-generator .form-notice").textContent.includes("已取消")')
    assert.equal(await js('document.querySelector(".legacy-generator .proposal").hidden'), true)
    assert.equal(await js('__calls.find(call => call.command === "ai_cancel").args.id === __calls.find(call => call.command === "ai_generate").args.request.id'), true)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
