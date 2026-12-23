import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

test('a parser-invalid batch can be repaired and then saved', { timeout: 20000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await js(`__click('生成', document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".generation-skill").options.length === 2')
    await js(`{
      __invalidProject = true;
      document.querySelector('input[type=checkbox][value=link]').checked = true;
      document.querySelector('input[type=url]').value = 'http://localhost:8888/home';
      document.querySelectorAll('.project-generator textarea')[1].value = '生成首页测试';
      __submit(document.querySelector('.project-generator'));
    }`)
    await waitFor('document.querySelector(".project-proposal .bad")?.textContent.includes("不支持的命令")')
    assert.equal(await js(`[...document.querySelectorAll('.project-proposal button')].find(node => node.textContent === '保存为独立项目').disabled`), true)
    await js(`__click('AI 修复规格语法', document.querySelector('.project-proposal'))`)
    await waitFor('__calls.filter(call => call.command === "ai_project_generate").length === 2')
    await waitFor('document.querySelector(".project-proposal .form-notice.ok")?.textContent.includes("语法检查通过")')
    assert.deepEqual(await js('__calls.filter(call => call.command === "ai_project_generate")[1].args.request.repairIssues'), [{path:'cypress/e2e/home/home-title.cy.js', error:'第 21 行：不支持的命令 within'}])
    assert.equal(await js(`[...document.querySelectorAll('.project-proposal button')].find(node => node.textContent === '保存为独立项目').disabled`), false)
    assert.equal(await js('__calls.filter(call=>call.command==="ai_project_generate")[1].args.request.outputLayout'),'case-per-file')
    await js(`__click('保存为独立项目', document.querySelector('.project-proposal'))`)
    await waitFor('__calls.some(call => call.command === "ai_project_save")')
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
