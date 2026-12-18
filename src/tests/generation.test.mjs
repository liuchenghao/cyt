import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

test('link generation probes without a runner session and saves each batch as a project', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await js(`__click('生成',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".generation-skill").options.length === 2')
    assert.equal(await js('document.querySelector(".generation-skill").value'), '/skills/SKILL.md')
    await js(`{
      const root = document.querySelector('.project-generator');
      root.querySelector('.generation-source input[value=link]').click();
      root.querySelector('input[type=url]').value = 'http://localhost:8888/home';
      root.querySelector('[aria-label="生成 / 更新要求（可选）"]').value = '覆盖首页标题';
      __submit(root);
    }`)
    await waitFor('Boolean(document.querySelector(".project-proposal:not([hidden])"))')
    assert.equal(await js('__calls.some(c => c.command === "pause_run" || c.command === "ai_page_context")'), false)
    const request = await js('__calls.find(c => c.command === "ai_project_generate").args.request')
    assert.deepEqual(request.sources, ['link'])
    assert.ok(request.pageContext.html.includes('Kitchen'))
    assert.equal(request.project, '')
    await js(`__click('保存为独立项目')`)
    await waitFor('__calls.some(c => c.command === "ai_project_save")')
    await waitFor('!document.querySelector(".project-proposal").textContent.includes("正在保存")')
    await js(`__click('打开项目运行')`)
    await waitFor('document.querySelector(".workspace-nav .active").textContent === "运行"')
    assert.equal(await js('document.querySelector("input[aria-label=项目目录]").value'), '/generated/batch-1')
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})

test('code mode includes source, reports probe failures, blocks invalid saves and discards cancelled batches', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await js(`__click('生成',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".generation-skill").options.length === 2')
    await js(`{
      const root = document.querySelector('.project-generator');
      root.querySelector('.generation-source input[value=link]').click();
      root.querySelector('input[type=url]').value = 'http://localhost:8888/home';
      root.querySelector('[aria-label="生成 / 更新要求（可选）"]').value = '覆盖标题';
      __probeError = true;
      __submit(root);
    }`)
    await waitFor('document.querySelector(".project-generator .bad")?.textContent.includes("页面探测超时")')
    assert.equal(await js('__calls.some(c => c.command === "ai_project_generate")'), false)
    await js(`document.querySelector('input[aria-label="项目目录"]').value = '/source'; __click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length === 1')
    await js(`__probeError = false; __invalidProject = true; document.querySelector('.generation-source input[value=project]').click()`)
    await waitFor('__calls.some(c => c.command === "ai_skills" && c.args.project === "/source")')
    await js(`__submit(document.querySelector('.project-generator'))`)
    await waitFor('document.querySelector(".project-proposal .bad")?.textContent.includes("不支持的命令")')
    const request = await js('__calls.find(c => c.command === "ai_project_generate").args.request')
    assert.equal(request.project, '/source')
    assert.deepEqual(request.sources, ['link', 'project'])
    assert.equal(await js(`[...document.querySelectorAll('.project-proposal button')].find(n => n.textContent === '保存为独立项目').disabled`), true)
    await js(`__invalidProject = false; __holdAi = true; document.querySelector('.generation-panel').open = true; __submit(document.querySelector('.project-generator'))`)
    await waitFor('Boolean(window.__finishAi)')
    await js(`__click('取消 AI', document.querySelector('.project-generator'))`)
    await waitFor('document.querySelector(".project-generator [data-generation-feedback]").textContent.includes("取消")')
    assert.equal(await js('document.querySelector(".project-proposal").hidden'), true)
    assert.equal(await js('__calls.some(c => c.command === "ai_project_save")'), false)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
