import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

async function checkHeights(browser, stage) {
  const controls = await browser.evaluate(`Array.from(document.querySelectorAll('button,input,select'))
    .filter(node => node.getClientRects().length && node.getBoundingClientRect().height > 0 && !node.closest('[hidden]'))
    .map(node => ({tag:node.tagName,type:node.type,label:node.getAttribute('aria-label') || node.textContent || node.placeholder,
      height:node.getBoundingClientRect().height}))`)
  assert.ok(controls.length > 10, `${stage} must actually show controls`)
  assert.deepEqual(controls.filter(control => Math.abs(control.height - 21) > 0.1), [], `${stage}: every visible control must be 21px high`)
}

test('all views use 21px buttons/inputs/selects while multiline editors remain usable', {timeout:30000}, async () => {
  const browser = await openBrowser(fixture, {width:1440,height:1000})
  const {evaluate:js,waitFor} = browser
  try {
    await waitFor('document.querySelector(".bar select").options.length===1')
    await js(`document.querySelector('[aria-label=项目目录]').value='/project'; __click('打开');`)
    await waitFor('document.querySelectorAll(".spec input").length===1')
    await js(`__runEvent('passed'); __commandEvent('passed'); document.querySelector('.case .fold').click()`)
    await checkHeights(browser,'runner and log')
    await js(`__click('生成',document.querySelector('.workspace-nav')); document.querySelector('.generation-source input[value=link]').click();
      document.querySelector('.generation-source input[value=requirements]').click(); document.querySelector('input[type=url]').value='https://example.test/'`)
    await waitFor('document.querySelector(".generation-skill").options.length===2')
    await checkHeights(browser,'generation and file upload')
    assert.equal(await js('document.querySelector(".generation-upload button").textContent'),'选择文件')
    assert.equal(await js('document.querySelector(".generation-upload button").getBoundingClientRect().height'),21)
    assert.equal(await js('document.querySelector("input[type=file]").getClientRects().length'),0)
    assert.ok(await js('document.querySelector("[aria-label=需求文档文字]").getBoundingClientRect().height > 21'))
    await js(`__click('探测链接页面',document.querySelector('.project-generator'))`)
    await waitFor('!document.querySelector(".project-generator form .source-editor").hidden')
    await js(`__click('编辑',document.querySelector('.project-generator form .source-editor'))`)
    await checkHeights(browser,'snapshot editor')
    assert.ok(await js('document.querySelector(".source-editor-input").getBoundingClientRect().height > 21'))
    await js(`__click('取消编辑',document.querySelector('.project-generator form .source-editor'));
      document.querySelector('[aria-label=需求文档文字]').value='首页包含标题'; __submit(document.querySelector('.project-generator'))`)
    await waitFor('!document.querySelector(".project-proposal").hidden')
    await js(`__click('编辑',document.querySelector('.project-files .source-editor'))`)
    await checkHeights(browser,'project review and code editor')
    await js(`__click('取消编辑',document.querySelector('.project-files .source-editor')); __click('设置')`)
    await waitFor('document.querySelector(".settings-form").textContent.includes("API Key 已保存")')
    await checkHeights(browser,'settings')
    await js(`__click('反馈')`)
    await waitFor('__calls.some(c=>c.command==="ai_feedback_list")')
    await checkHeights(browser,'feedback')
    await js(`__click('日志',document.querySelector('.workspace-nav'))`)
    await waitFor('__calls.some(c=>c.command==="ai_operation_list")')
    await checkHeights(browser,'operation history')
    await js(`__click('运行',document.querySelector('.workspace-nav')); __click('AI 调整',document.querySelector('.case'))`)
    await checkHeights(browser,'AI adjustment drawer')
    assert.deepEqual(browser.exceptions,[])
  } finally {await browser.close()}
})

test('long case-title buttons remain 21px and preserve their full label', {timeout:20000}, async () => {
  const browser = await openBrowser(fixture, {width:1200,height:900})
  const {evaluate:js,waitFor} = browser
  try {
    await waitFor('document.querySelector(".bar select").options.length===1')
    await js(`__emit({id:'long-case',phase:'test',status:'failed',spec:'cypress/e2e/long.cy.js',test:'很长的用例标题'.repeat(30),detail:'完整失败说明'.repeat(30)})`)
    await checkHeights(browser,'long case title')
    assert.equal(await js('getComputedStyle(document.querySelector(".case-target")).whiteSpace'),'nowrap')
    assert.equal(await js('document.querySelector(".case-target").title'),await js('document.querySelector(".case-target").textContent'))
    assert.deepEqual(browser.exceptions,[])
  } finally {await browser.close()}
})
