import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

async function prepare(browser) {
  const { evaluate: js, waitFor } = browser
  await js(`document.querySelector('input[aria-label="项目目录"]').value = '/project'; __click('打开')`)
  await waitFor('document.querySelectorAll(".spec input").length === 1')
  await js(`__runEvent('passed'); __commandEvent('passed');
    __emit({id:'case-2',phase:'test',status:'passed',spec:'cypress/e2e/second.cy.js',test:'第二页 / case'});
    __emit({id:'command-2',phase:'command',status:'passed',spec:'cypress/e2e/second.cy.js',test:'第二页 / case',command:'get "h2"'});`)
}

test('only AI adjustment opens the drawer; selection switches its content without reopening after close', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js } = browser
  try {
    await prepare(browser)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), true)
    await js(`document.querySelector('.case-target').click()`)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), true, 'case title must not implicitly open AI adjustment')
    assert.equal(await js('document.querySelector(".case-target").getAttribute("aria-pressed")'), 'true')
    await js(`document.querySelectorAll('.case')[1].click()`)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), true, 'case row must not implicitly open AI adjustment')
    await js(`__click('AI 调整', document.querySelector('.case'))`)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), false)
    assert.equal(await js('document.querySelector(".ai-drawer [aria-label=用例说明]").value'), '首页 / case')
    await js(`document.querySelector('.ai-drawer [aria-label=调整页面]').value = '/old';
      document.querySelector('.ai-drawer [aria-label=页面说明]').value = '旧页面';
      document.querySelectorAll('.case-target')[1].click()`)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), false)
    assert.equal(await js('document.querySelector(".ai-drawer [aria-label=用例说明]").value'), '第二页 / case')
    assert.equal(await js('document.querySelector(".ai-drawer [aria-label=调整页面]").value'), '', 'switching clears the other case\'s page context')
    assert.deepEqual(await js('[...document.querySelectorAll(".ai-drawer .adjust-step code")].map(node => node.textContent)'), ['1. get "h2"'])
    await js(`__click('关闭', document.querySelector('.ai-drawer')); document.querySelector('.case-target').click()`)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), true, 'selection after closing cannot reopen it')
    await js(`__click('AI 调整', document.querySelectorAll('.case')[1])`)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), false)
    await js(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})); document.querySelector('.case').click()`)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), true, 'Escape also keeps it closed on later selection')
    assert.equal(await js('__calls.some(call => ["run_specs","pause_run","ai_adjust","ai_page_context","ai_page_apply"].includes(call.command))'), false)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})

test('closing a busy adjustment does not let case selection reopen or retarget its pending request', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await prepare(browser)
    await js(`__click('AI 调整', document.querySelector('.case'));
      document.querySelector('.ai-drawer [aria-label=用例说明]').value = '更新标题';
      __holdAi = true; __submit(document.querySelector('.ai-drawer'))`)
    await waitFor('Boolean(window.__finishAi)')
    await js(`__click('关闭', document.querySelector('.ai-drawer')); document.querySelectorAll('.case-target')[1].click()`)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), true)
    assert.equal(await js('document.querySelector(".ai-drawer .target-label").textContent'), 'cypress/e2e/home.cy.js · 首页 / case')
    await js(`__click('AI 调整', document.querySelectorAll('.case')[1])`)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), false, 'explicit action can show the still-running editor')
    assert.match(await js('document.querySelector(".ai-drawer .form-notice").textContent'), /请先完成或取消/)
    await js(`__click('取消 AI', document.querySelector('.ai-drawer'))`)
    await waitFor('document.querySelector(".ai-drawer .form-notice").textContent.includes("已取消")')
    assert.equal(await js('__calls.filter(c => c.command === "ai_adjust").length'), 1)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
