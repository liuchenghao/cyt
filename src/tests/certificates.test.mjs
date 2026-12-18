import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

test('certificate switches default to verification and share the session opt-in without persistence', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await waitFor('document.querySelector(".bar select").options.length === 1')
    assert.equal(await js('[...document.querySelectorAll(".certificate-policy input")].every(input => !input.checked)'), true)
    await js(`__click('生成',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".generation-skill").options.length === 2')
    await js(`{
      const root = document.querySelector('.project-generator');
      root.querySelector('.generation-source input[value=link]').click();
      root.querySelector('input[type=url]').value = 'https://localhost:8888';
      __click('探测链接页面', root);
    }`)
    await waitFor('__calls.filter(c => c.command === "probe_page_url").length === 1')
    assert.equal(await js('__calls.find(c => c.command === "probe_page_url").args.ignoreCertificateErrors'), false)
    await waitFor('!document.querySelector(".project-generator .certificate-policy input").disabled')
    await js(`document.querySelector('.project-generator .certificate-policy input').click()`)
    assert.equal(await js('document.querySelector(".project-generator .source-review").hidden'), true, 'changing policy discards the old snapshot')
    assert.equal(await js('document.querySelector(".project-generator .certificate-warning").hidden'), false)
    await js(`__submit(document.querySelector('.project-generator'))`)
    await waitFor('__calls.some(c => c.command === "ai_project_generate")')
    assert.equal(await js('__calls.filter(c => c.command === "probe_page_url")[1].args.ignoreCertificateErrors'), true)
    assert.equal(await js('document.querySelector(".bar .certificate-policy input").checked'), true, 'probe opt-in must also be visible in the runner')

    await js(`__click('运行', document.querySelector('.workspace-nav'));
      document.querySelector('input[aria-label="项目目录"]').value = '/project'; __click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length === 1')
    await js(`__click('运行', document.querySelector('.bar'))`)
    await waitFor('Boolean(window.__finishRun)')
    assert.equal(await js('__calls.find(c => c.command === "run_specs").args.request.ignoreCertificateErrors'), true)
    assert.equal(await js('document.querySelector(".bar .certificate-policy input").disabled'), true)
    await js(`__runEvent('passed'); __commandEvent('passed'); __finishRun({passed:1,failed:0,cancelled:false,tests:[]})`)
    await waitFor('!document.querySelector(".bar .certificate-policy input").disabled')
    await js(`document.querySelector('.bar .certificate-policy input').click(); __click('运行', document.querySelector('.case'))`)
    await waitFor('__calls.filter(c => c.command === "run_specs").length === 2')
    assert.equal(await js('__calls.filter(c => c.command === "run_specs")[1].args.request.ignoreCertificateErrors'), false, 'case reruns use the revoked opt-in')
    await js(`__finishRun({passed:1,failed:0,cancelled:false,tests:[]})`)
    await waitFor('!document.querySelector(".bar .certificate-policy input").disabled')
    assert.equal(await js('__calls.some(c => c.command === "ai_settings_save")'), false)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
