import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

async function prepare(browser) {
  const { evaluate: js, waitFor } = browser
  await js(`document.querySelector('input[aria-label="项目目录"]').value = '/project'; __click('打开')`)
  await waitFor('document.querySelectorAll(".spec input").length === 1')
  await js(`document.querySelector('input[aria-label=baseUrl]').value = 'https://www.cnfin.com/';
    __runEvent('passed'); __commandEvent('passed', 'href', 'should "have.attr", "href", "//www.imsilkroad.com/news/category/yidaiyiludajiangtang"')`)
}

test('selecting a case opens its href target without opening AI or rerunning the spec', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await prepare(browser)
    await js(`document.querySelector('.case-target').click()`)
    await waitFor('__calls.some(c => c.command === "navigate_test_page")')
    assert.equal(await js('__calls.find(c => c.command === "navigate_test_page").args.url'), 'https://www.imsilkroad.com/news/category/yidaiyiludajiangtang')
    await waitFor('document.querySelector(".banner").textContent.includes("已打开链接目标")')
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), true)
    assert.equal(await js('document.querySelector(".ai-drawer [aria-label=调整页面]").value'), 'https://www.imsilkroad.com/news/category/yidaiyiludajiangtang')
    assert.equal(await js('__calls.some(c => ["run_specs","ai_adjust","ai_apply","resume_run"].includes(c.command))'), false)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})

test('href navigation waits for pause confirmation and stays closed if the drawer is closed while loading', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await prepare(browser)
    await js(`__click('运行', document.querySelector('.bar'))`)
    await waitFor('Boolean(window.__finishRun)')
    await js(`__runEvent('running'); __commandEvent('passed', 'href', 'should "have.attr", "href", "//www.imsilkroad.com/news/category/yidaiyiludajiangtang"');
      __holdNavigation = true; __click('AI 调整', document.querySelector('.case'))`)
    await waitFor('Boolean(window.__finishPause)')
    assert.equal(await js('__calls.some(c => c.command === "navigate_test_page")'), false)
    await js(`__finishPause()`)
    await waitFor('Boolean(window.__finishNavigation)')
    assert.equal(await js('[...document.querySelectorAll(".bar button")].find(b => b.textContent === "继续运行").disabled'), true)
    await js(`__click('关闭', document.querySelector('.ai-drawer')); __finishNavigation()`)
    await waitFor('document.querySelector(".banner").textContent.includes("已打开链接目标")')
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), true)
    assert.equal(await js('__calls.some(c => c.command === "resume_run")'), false)
    assert.equal(await js('document.querySelector(".status").textContent'), '已暂停')
    await js(`__finishRun({passed:1,failed:0,cancelled:false,tests:[]})`)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})

test('unsafe hrefs are refused without pausing or sending a navigation command', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await prepare(browser)
    await js(`__commandEvent('passed', 'unsafe-href', 'should "have.attr", "href", "javascript:alert(1)"'); document.querySelector('.case-target').click()`)
    await waitFor('document.querySelector(".banner").textContent.includes("HTTP(S)")')
    assert.equal(await js('__calls.some(c => ["navigate_test_page","pause_run"].includes(c.command))'), false)
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'), true)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
