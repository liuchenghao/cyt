import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

async function prepare(browser) {
  await browser.evaluate(`document.querySelector('input[aria-label="项目目录"]').value = '/project'; __click('打开')`)
  await browser.waitFor('document.querySelectorAll(".spec input").length === 1')
}

test('three rounds keep distinct logs, ignore late events, and reset without losing project selection', {timeout:30000}, async () => {
  const browser = await openBrowser(fixture)
  const {evaluate:js,waitFor} = browser
  try {
    await prepare(browser)
    assert.equal(await js('document.querySelector("[aria-label=测试轮次]").value'),'1')
    await js(`document.querySelector('[aria-label=测试轮次]').value = '3'; __click('运行',document.querySelector('.bar'))`)
    for (let round=1;round<=3;round++) {
      await waitFor(`__calls.filter(c=>c.command==='run_specs').length === ${round}`)
      assert.equal(await js('document.querySelector("[aria-label=测试轮次]").disabled'),true)
      assert.equal(await js('[...document.querySelectorAll(".bar button")].find(b=>b.textContent==="重置").disabled'),true)
      if (round===2) {
        await js(`__emit({id:'late-case',phase:'test',status:'passed',spec:'cypress/e2e/home.cy.js',test:'late',runId:__calls.filter(c=>c.command==='run_specs')[0].args.request.runId})`)
        assert.equal(await js('document.querySelectorAll(".case").length'),1,'late first-round events cannot create a new row')
      }
      const status = round===2 ? 'failed' : 'passed'
      await js(`__runEvent('${status}'); __runEvent('${status}'); __commandEvent('${status}','step-1','get "title-${round}"');
        __finishRun({passed:${round===2?0:1},failed:${round===2?1:0},cancelled:false,tests:[{spec:'cypress/e2e/home.cy.js',name:'首页 / case',status:'${status}',error:${round===2?"'real failure'":'null'}}]})`)
    }
    await waitFor('!document.querySelector("[aria-label=测试轮次]").disabled')
    assert.equal(await js('document.querySelector(".metric b").textContent'),'2')
    assert.equal(await js('document.querySelectorAll(".metric b")[1].textContent'),'1')
    assert.equal(await js('document.querySelectorAll(".case").length'),3)
    assert.equal(await js('document.querySelectorAll(".cmd").length'),3)
    assert.deepEqual(await js('[...document.querySelectorAll(".round-heading")].map(n=>n.textContent)'),['第 1 / 3 轮','第 2 / 3 轮','第 3 / 3 轮'])
    assert.equal(await js('new Set(__calls.filter(c=>c.command==="run_specs").map(c=>c.args.request.runId)).size'),3)
    await js(`__click('AI 调整', document.querySelector('.case'))`)
    assert.ok((await js('document.querySelector(".ai-drawer .adjust-step code").textContent')).includes('title-1'),'old round selection uses its own steps')
    await js(`__click('重置',document.querySelector('.bar'))`)
    assert.equal(await js('document.querySelectorAll(".case,.cmd,.round-heading").length'),0)
    assert.equal(await js('document.querySelector(".metric b").textContent'),'0')
    assert.equal(await js('document.querySelector(".status").textContent'),'空闲')
    assert.equal(await js('document.querySelector("[aria-label=测试轮次]").value'),'1')
    assert.equal(await js('document.querySelector(".spec input").checked'),true)
    assert.equal(await js('document.querySelector("[aria-label=项目目录]").value'),'/project')
    assert.equal(await js('document.querySelector(".ai-drawer").hidden'),true)
    assert.equal(await js('__calls.some(c=>c.command==="stop_run")'),false,'idle reset never terminates a browser process')
    assert.deepEqual(browser.exceptions,[])
  } finally {await browser.close()}
})

test('stop prevents remaining rounds and invalid counts cannot start a run', {timeout:30000}, async () => {
  const browser = await openBrowser(fixture)
  const {evaluate:js,waitFor} = browser
  try {
    await prepare(browser)
    await js(`document.querySelector('[aria-label=测试轮次]').value='0'; __click('运行',document.querySelector('.bar'))`)
    assert.equal(await js('__calls.some(c=>c.command==="run_specs")'),false)
    assert.match(await js('document.querySelector(".banner").textContent'),/1 到 100/)
    await js(`document.querySelector('[aria-label=测试轮次]').value='5'; __click('运行',document.querySelector('.bar'))`)
    await waitFor('Boolean(window.__finishRun)')
    await js(`__runEvent('passed'); __click('停止',document.querySelector('.bar')); __finishRun({passed:1,failed:0,cancelled:false,tests:[]})`)
    await waitFor('document.querySelector(".status").textContent==="已停止"')
    assert.equal(await js('__calls.filter(c=>c.command==="run_specs").length'),1)
    assert.equal(await js('__calls.filter(c=>c.command==="stop_run").length'),1)
    assert.deepEqual(browser.exceptions,[])
  } finally {await browser.close()}
})

test('empty interrupted, stopped and unexecuted summaries never create a passing log row', {timeout:30000}, async () => {
  const browser=await openBrowser(fixture),{evaluate:js,waitFor}=browser
  try {
    await prepare(browser)
    const scenarios=[
      {result:{interruption:'browser did not start'},status:'已中断',text:'运行中断'},
      {result:{cancelled:true},status:'已停止',text:'运行已停止'},
      {result:{},status:'无结果',text:'没有测试'},
    ]
    for(const [index,scenario] of scenarios.entries()) {
      if(index)await js(`__click('重置',document.querySelector('.bar'))`)
      await js(`__click('运行',document.querySelector('.bar'))`)
      await waitFor(`__calls.filter(call=>call.command==='run_specs').length===${index+1}`)
      await js(`__finishRun(${JSON.stringify({passed:0,failed:0,cancelled:false,tests:[],...scenario.result})})`)
      await waitFor(`document.querySelector('.status').textContent===${JSON.stringify(scenario.status)}`)
      assert.equal(await js('document.querySelectorAll(".case.passed").length'),0)
      assert.match(await js('document.querySelector(".case").textContent'),new RegExp(scenario.text))
      assert.equal(await js('document.querySelector(".metric b").textContent'),'0')
    }
    assert.deepEqual(browser.exceptions,[])
  } finally {await browser.close()}
})

test('pause at a round boundary waits for explicit continue before starting the next round', {timeout:30000}, async () => {
  const browser = await openBrowser(fixture)
  const {evaluate:js,waitFor} = browser
  try {
    await prepare(browser)
    await js(`document.querySelector('[aria-label=测试轮次]').value='2'; __click('运行',document.querySelector('.bar'))`)
    await waitFor('Boolean(window.__finishRun)')
    await js(`__click('暂停',document.querySelector('.bar'))`)
    await waitFor('Boolean(window.__finishPause)')
    await js(`__runEvent('passed'); __finishRun({passed:1,failed:0,cancelled:false,tests:[]}); __finishPause()`)
    await waitFor('document.querySelector(".status").textContent==="已暂停"')
    assert.equal(await js('__calls.filter(c=>c.command==="run_specs").length'),1)
    await js(`__click('继续运行',document.querySelector('.bar'))`)
    await waitFor('__calls.filter(c=>c.command==="run_specs").length===2')
    await js(`__finishRun({passed:1,failed:0,cancelled:false,tests:[]})`)
    await waitFor('document.querySelector(".status").textContent==="已通过"')
    assert.equal(await js('__calls.filter(c=>c.command==="resume_run").length'),1)
    assert.deepEqual(browser.exceptions,[])
  } finally {await browser.close()}
})

test('reset preserves memory overlays and refuses to discard a busy AI task', {timeout:30000}, async () => {
  const browser = await openBrowser(fixture)
  const {evaluate:js,waitFor} = browser
  try {
    await prepare(browser)
    await js(`__runEvent('failed'); __commandEvent('failed'); __click('AI 调整',document.querySelector('.case'));
      document.querySelector('.ai-drawer [aria-label=用例说明]').value='更新标题'; __holdAi=true; __submit(document.querySelector('.ai-drawer'))`)
    await waitFor('Boolean(window.__finishAi)')
    await js(`__click('重置',document.querySelector('.bar'))`)
    assert.equal(await js('document.querySelectorAll(".case").length'),1)
    assert.match(await js('document.querySelector(".banner").textContent'),/AI 操作/)
    await js(`__finishAi(__proposal)`)
    await waitFor('!document.querySelector(".ai-drawer .proposal").hidden')
    await js(`__click('叠加调整（不改源文件）',document.querySelector('.ai-drawer'))`)
    await waitFor('document.querySelector(".ai-drawer .proposal").textContent.includes("源规格文件未修改")')
    await js(`__click('重置',document.querySelector('.bar')); __click('运行',document.querySelector('.bar'))`)
    await waitFor('Boolean(window.__finishRun)')
    assert.equal(await js('__calls.find(c=>c.command==="run_specs").args.request.overrides["cypress/e2e/home.cy.js"]'),await js('__proposal.updated'))
    await js(`__finishRun({passed:1,failed:0,cancelled:false,tests:[]})`)
    await waitFor('document.querySelector(".status").textContent==="已通过"')
    assert.deepEqual(browser.exceptions,[])
  } finally {await browser.close()}
})
