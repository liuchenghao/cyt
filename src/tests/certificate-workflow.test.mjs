import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

test('certificate opt-in follows a generated project into its first run and can be revoked for both views', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await js(`__click('生成',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".generation-skill").options.length === 2')
    await js(`{
      const root = document.querySelector('.project-generator');
      root.querySelector('.generation-source input[value=link]').click();
      root.querySelector('input[type=url]').value = 'https://www.cnfin.com/';
      root.querySelector('.certificate-policy input').click();
      __submit(root);
    }`)
    await waitFor('Boolean(document.querySelector(".project-proposal:not([hidden])"))')
    assert.equal(await js('__calls.find(c => c.command === "probe_page_url").args.ignoreCertificateErrors'), true)
    await js(`__click('保存为独立项目')`)
    await waitFor('!document.querySelector(".project-proposal").textContent.includes("正在保存")')
    await js(`__click('打开项目运行')`)
    await waitFor('document.querySelector(".workspace-nav .active").textContent === "运行"')
    await js(`__click('运行', document.querySelector('.bar'))`)
    await waitFor('Boolean(window.__finishRun)')
    assert.equal(await js('__calls.find(c => c.command === "run_specs").args.request.ignoreCertificateErrors'), true, 'the generated project must keep the user\'s explicit certificate opt-in')
    assert.equal(await js('[...document.querySelectorAll(".certificate-policy input")].every(input => input.disabled)'), true, 'cannot change the shared policy during a run')
    await js(`__finishRun({passed:1,failed:0,cancelled:false,tests:[]})`)
    await waitFor('!document.querySelector(".bar .certificate-policy input").disabled')
    await js(`document.querySelector('.bar .certificate-policy input').click(); __click('生成',document.querySelector('.workspace-nav'))`)
    assert.equal(await js('document.querySelector(".project-generator .certificate-policy input").checked'), false, 'turning off applies to probing too')
    assert.equal(await js('document.querySelector(".project-generator .source-review").hidden'), true, 'revoking opt-in invalidates the captured evidence')
    await js(`__click('探测链接页面', document.querySelector('.project-generator'))`)
    await waitFor('__calls.filter(c => c.command === "probe_page_url").length === 2')
    assert.equal(await js('__calls.filter(c => c.command === "probe_page_url")[1].args.ignoreCertificateErrors'), false)
    assert.equal(await js('__calls.some(c => c.command === "ai_settings_save")'), false)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
