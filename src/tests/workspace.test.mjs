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

    await js(`__click('生成',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".generation-skill").options.length === 2')
    assert.equal(await js('document.querySelector(".generation-skill").value'), '/skills/SKILL.md', 'code-test-design is selected by default')
    await js(`{
      const root = document.querySelector('.project-generator');
      const mode = root.querySelector('select'); mode.value = 'single'; mode.dispatchEvent(new Event('change'));
      root.querySelector('.generation-source input[value=project]').click();
      root.querySelector('input[placeholder="cypress/e2e/generated/generated-case.cy.js"]').value = 'cypress/e2e/home.cy.js';
      root.querySelector('[aria-label="生成 / 更新要求（可选）"]').value = '根据 Skill 覆盖首页';
      __submit(root);
    }`)
    await waitFor('!document.querySelector(".project-generator .proposal").hidden')
    const output = await js('document.querySelector(".project-generator .stream-output").textContent')
    for (const text of ['custom / configured-model', '读取：src/views/survey.vue', '正在整理最终提案', '正在分析 Skill…']) assert.ok(output.includes(text), output)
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
    assert.equal(await js('__calls.filter(call => call.command === "run_specs")[1].args.request.manual'), true)
    assert.equal(await js('__calls.filter(call => call.command === "run_specs")[1].args.request.round'), undefined)
    assert.equal(await js('__calls.filter(call => call.command === "run_specs")[1].args.request.overrides["cypress/e2e/home.cy.js"]'), await js('window.__proposal.updated'))
    await js(`__runEvent('running'); __commandEvent('running', 'rerun-1', 'get ".newer"'); __commandEvent('passed', 'rerun-1', 'get ".newer"')`)
    assert.equal(await js(`document.querySelectorAll('.group[data-round="1"] .cmd').length`), 2, 'previous-round steps remain unchanged')
    assert.equal(await js(`document.querySelectorAll('.group[data-round="0"] .cmd').length`), 1, 'manual execution shows its steps in the current view')
    assert.equal(await js(`document.querySelectorAll('.result-round-tabs [role="tab"]').length`), 2, 'manual execution does not add a round')
    await js(`__finishRun({passed: 0, failed: 0, tests: [{spec: 'cypress/e2e/home.cy.js', name: '首页 / case', status: 'pinned', error: null}], cancelled: false})`)
    await waitFor('document.querySelector(".status").textContent === "已停下"')
    assert.equal(await js(`document.querySelector('.group[data-round="0"] .cmd .tag').textContent`), '通过', 'completed steps keep a visible status')
    assert.ok((await js('document.querySelector(".banner").textContent')).includes('停在第 1 步'))
    await js(`__click('AI 调整', document.querySelector('.group[data-round="0"] .case')); __click('返回原用例', document.querySelector('.ai-drawer'))`)
    await js(`__click('运行', document.querySelector('.group[data-round="0"] .case'))`)
    await waitFor('__calls.filter(call => call.command === "run_specs").length === 3')
    assert.equal(await js('__calls.filter(call => call.command === "run_specs")[2].args.request.untilCommand'), 0, 'case row runs the complete case')
    assert.deepEqual(await js('__calls.filter(call => call.command === "run_specs")[2].args.request.overrides'), {})
    await js(`__finishRun({passed: 1, failed: 0, tests: [{spec: 'cypress/e2e/home.cy.js', name: '首页 / case', status: 'passed', error: null}], cancelled: false})`)
    await waitFor('document.querySelector(".status").textContent === "已通过"')

    // Invalid parser output remains reviewable but can never be applied from the UI.
    await js(`__click('生成',document.querySelector('.workspace-nav')); document.querySelector('.generation-panel').open = true;
      __proposal.validation = {ok: false, error: '不支持的命令'}; __submit(document.querySelector('.project-generator'))`)
    await waitFor('document.querySelector(".project-generator .proposal .bad")?.textContent.includes("不支持的命令")')
    assert.equal(await js(`[...document.querySelectorAll('.project-generator .proposal button')].find(node => node.textContent === '应用用例修改').disabled`), true)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})

test('adjusted reruns show their result and highlight both complete sources', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await waitFor('document.querySelector(".bar select").options.length === 1')
    await js(`document.querySelector('input[aria-label="项目目录"]').value = '/project'; __click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length === 1')
    await js(`__runEvent('failed'); __commandEvent('failed');
      __proposal = {...__proposal,
        original: 'it("case", () => {\\n  cy.get(".old").should("be.visible")\\n})',
        updated: 'it("case", () => {\\n  cy.get(".old").should("not.exist")\\n})'};
      __click('AI 调整', document.querySelector('.case'));
      document.querySelector('.ai-drawer [aria-label="用例说明"]').value = '检查元素不存在';
      __submit(document.querySelector('.ai-drawer'))`)
    await waitFor('!document.querySelector(".ai-drawer .proposal").hidden')
    assert.equal(await js('document.querySelectorAll(".ai-drawer .source-columns .source-code")[0].textContent'), await js('__proposal.original'))
    assert.equal(await js('document.querySelectorAll(".ai-drawer .source-columns .source-code")[1].textContent'), await js('__proposal.updated'))
    assert.deepEqual(await js(`[...document.querySelectorAll('.ai-drawer .source-columns .removed')].map(node => node.textContent.trim())`), ['cy.get(".old").should("be.visible")'])
    assert.deepEqual(await js(`[...document.querySelectorAll('.ai-drawer .source-columns .added')].map(node => node.textContent.trim())`), ['cy.get(".old").should("not.exist")'])
    await js(`__click('叠加调整（不改源文件）', document.querySelector('.ai-drawer'))`)
    await waitFor('document.querySelector(".ai-drawer .proposal").textContent.includes("源规格文件未修改")')
    const outcomes = [
      { summary: {passed: 1, failed: 0, cancelled: false, tests: [{spec: 'cypress/e2e/home.cy.js', name: '首页 / case', status: 'passed', error: null}]}, status: '已通过', message: '运行通过', tag: '通过' },
      { summary: {passed: 0, failed: 1, cancelled: false, tests: [{spec: 'cypress/e2e/home.cy.js', name: '首页 / case', status: 'failed', error: '找不到元素'}]}, status: '有失败', message: '找不到元素', tag: '失败' },
      { summary: {passed: 0, failed: 0, cancelled: true, tests: []}, status: '已停止', message: '已停止', tag: '已停止' },
    ]
    for (const outcome of outcomes) {
      const count = await js('__calls.filter(call => call.command === "run_specs").length')
      await js(`__click('运行调整后的用例', document.querySelector('.ai-drawer'))`)
      await waitFor(`__calls.filter(call => call.command === "run_specs").length === ${count + 1}`)
      assert.equal(await js('document.querySelector(".ai-drawer .proposal .form-notice:last-child").textContent'), '正在运行调整后的用例…')
      await js(`__runEvent('running'); __commandEvent('running'); __commandEvent('passed');
        __finishRun(${JSON.stringify(outcome.summary)})`)
      await waitFor(`document.querySelector('.status').textContent === ${JSON.stringify(outcome.status)}`)
      await waitFor(`document.querySelector('.ai-drawer .proposal .form-notice:last-child').textContent.includes(${JSON.stringify(outcome.message)})`)
      assert.equal(await js('document.querySelector(".case .tag").textContent'), outcome.tag)
      assert.equal(await js('document.querySelector(".metric b").textContent'), String(outcome.summary.passed))
      assert.equal(await js('document.querySelectorAll(".metric b")[1].textContent'), String(outcome.summary.failed))
      if (outcome.summary.failed) assert.equal(await js('document.querySelector(".ai-drawer .proposal .form-notice:last-child").classList.contains("bad")'), true)
    }
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})

test('selecting a case updates an explicitly opened AI adjustment without running it', { timeout: 20000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await waitFor('document.querySelector(".bar select").options.length === 1')
    await js(`document.querySelector('input[aria-label="项目目录"]').value = '/project'; __click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length === 1')
    await js(`
      __runEvent('passed'); __commandEvent('passed');
      __emit({id: 'case-2', phase: 'test', status: 'failed', spec: 'cypress/e2e/missing.cy.js', test: '缺失 / 不存在的控件'});
      __emit({id: 'missing-step', phase: 'command', status: 'failed', spec: 'cypress/e2e/missing.cy.js',
        test: '缺失 / 不存在的控件', command: 'get "#not-a-real-control"'});
      document.querySelector('.case-target').click();
    `)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), true, 'selection alone does not open the drawer')
    await js(`__click('AI 调整', document.querySelector('.case'))`)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), false)
    assert.equal(await js('document.querySelector(".ai-drawer .target-label").textContent'), 'cypress/e2e/home.cy.js · 首页 / case')
    assert.equal(await js('document.querySelector(".group").classList.contains("shut")'), false)
    assert.equal(await js('document.querySelector(".case-target").getAttribute("aria-pressed")'), 'true')
    await js(`
      const drawer = document.querySelector('.ai-drawer');
      drawer.scrollTop = drawer.scrollHeight;
    `)
    assert.ok(await js('document.querySelector(".ai-drawer").scrollTop > 0'), 'the old panel position is below the target heading')
    await js(`document.querySelectorAll('.case')[1].click()`)
    assert.equal(await js('document.querySelector(".ai-drawer").scrollTop'), 0)
    assert.equal(await js('document.querySelector(".ai-drawer .target-label").textContent'), 'cypress/e2e/missing.cy.js · 缺失 / 不存在的控件')
    assert.equal(await js('document.querySelector(".ai-drawer input[readonly]").value'), 'cypress/e2e/missing.cy.js')
    assert.equal(await js('document.querySelector(".ai-drawer [aria-label=用例说明]").value'), '缺失 / 不存在的控件')
    assert.deepEqual(await js(`[...document.querySelectorAll('.ai-drawer .adjust-step code')].map(node => node.textContent)`), ['1. get "#not-a-real-control"'])
    assert.deepEqual(await js(`[...document.querySelectorAll('.case-target')].map(node => node.getAttribute('aria-pressed'))`), ['false', 'true'])
    assert.equal(await js('__calls.some(call => ["run_specs", "pause_run", "ai_adjust"].includes(call.command))'), false, 'selection only locates the editor')

    await js(`document.querySelectorAll('.case .fold')[1].click()`)
    assert.equal(await js('document.querySelectorAll(".group")[1].classList.contains("shut")'), true, 'the triangle still controls folding')
    assert.equal(await js('document.querySelector(".ai-drawer [aria-label=用例说明]").value'), '缺失 / 不存在的控件')
    await js(`document.querySelector('.ai-drawer [aria-label=用例说明]').value = '更新缺失控件的定位';
      const step = document.querySelector('.ai-drawer .adjust-step');
      step.querySelector('textarea').value = '替换失效选择器';
      step.querySelector('input').checked = true;
      __emit({id: 'missing-step-2', phase: 'command', status: 'passed', spec: 'cypress/e2e/missing.cy.js',
        test: '缺失 / 不存在的控件', command: 'should "exist"'});
      document.querySelectorAll('.case-target')[1].click()`)
    assert.equal(await js('document.querySelector(".ai-drawer [aria-label=用例说明]").value'), '更新缺失控件的定位', 'selecting the same case keeps its draft')
    assert.equal(await js('document.querySelectorAll(".ai-drawer .adjust-step").length'), 2, 'reselecting includes newly recorded steps')
    assert.equal(await js('document.querySelector(".ai-drawer .adjust-step textarea").value'), '替换失效选择器')
    assert.equal(await js('document.querySelector(".ai-drawer .adjust-step input").checked'), true)

    await js(`__holdAi = true; __submit(document.querySelector('.ai-drawer'))`)
    await waitFor('Boolean(window.__finishAi)')
    await js(`document.querySelector('.case-target').click()`)
    assert.equal(await js('document.querySelector(".ai-drawer .target-label").textContent'), 'cypress/e2e/missing.cy.js · 缺失 / 不存在的控件', 'an active AI request keeps its target')
    assert.deepEqual(await js(`[...document.querySelectorAll('.case-target')].map(node => node.getAttribute('aria-pressed'))`), ['false', 'true'])
    assert.ok((await js('document.querySelector(".ai-drawer .form-notice").textContent')).includes('请先完成或取消当前 AI 操作'))
    await js(`__click('取消 AI', document.querySelector('.ai-drawer'))`)
    await waitFor('document.querySelector(".ai-drawer .form-notice").textContent.includes("已取消")')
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
    await js(`__click('生成',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".generation-skill").options.length === 2')
    await js(`{
      const root = document.querySelector('.project-generator');
      const mode = root.querySelector('select'); mode.value = 'single'; mode.dispatchEvent(new Event('change'));
      root.querySelector('.generation-source input[value=project]').click();
      root.querySelector('[aria-label="生成 / 更新要求（可选）"]').value = '生成测试';
      __holdAi = true; __submit(root);
    }`)
    await waitFor('Boolean(window.__finishAi)')
    await js(`__click('取消 AI', document.querySelector('.project-generator'))`)
    await waitFor('__calls.some(call => call.command === "ai_cancel")')
    await waitFor('document.querySelector(".project-generator [data-generation-feedback]").textContent.includes("已取消")')
    assert.equal(await js('document.querySelector(".project-generator .proposal").hidden'), true)
    assert.equal(await js('__calls.find(call => call.command === "ai_cancel").args.id === __calls.find(call => call.command === "ai_generate").args.request.id'), true)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
