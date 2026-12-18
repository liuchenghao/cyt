import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

test('failed probes never leave an ongoing status or stale snapshot in either entry point', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await js(`__click('生成',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".generation-skill").options.length === 2')
    await js(`{
      const root = document.querySelector('.project-generator');
      root.querySelector('.generation-source input[value=link]').click();
      root.querySelector('input[type=url]').value = 'https://www.cnfin.com/';
      __probeError = true;
      __click('探测链接页面', root);
    }`)
    await waitFor('document.querySelector(".project-generator form .bad")?.textContent.includes("页面探测超时")')
    assert.equal(await js('document.querySelector(".project-generator form").textContent.includes("正在探测页面")'), false)
    assert.equal(await js('document.querySelector(".project-generator .source-review").hidden'), true)
    await js(`__submit(document.querySelector('.project-generator'))`)
    await waitFor('__calls.filter(c => c.command === "probe_page_url").length === 2')
    await waitFor('!document.querySelector(".project-generator form button.primary").disabled')
    assert.equal(await js('document.querySelector(".project-generator form").textContent.includes("正在探测页面")'), false)
    assert.equal(await js('__calls.some(c => c.command === "ai_project_generate")'), false)
    await js(`__probeError = false; __submit(document.querySelector('.project-generator'))`)
    await waitFor('__calls.some(c => c.command === "ai_project_generate")')
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
