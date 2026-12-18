import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

const sizes=[{width:960,height:640,deviceScaleFactor:2},{width:800,height:600,deviceScaleFactor:1.25},
  {width:700,height:500,deviceScaleFactor:1.5},{width:640,height:480},{width:540,height:480}]

async function geometry(browser) {
  return browser.evaluate(`(() => {
    const main=document.querySelector('.main'), bar=document.querySelector('.bar'), panel=document.querySelector('.panel');
    const controls=[...bar.querySelectorAll('button,select,.run-rounds,.certificate-policy')];
    const bounds=bar.getBoundingClientRect();
    return {width:innerWidth,height:innerHeight,panelHeight:panel.getBoundingClientRect().height,
      barOverflow:bar.scrollWidth-bar.clientWidth,mainOverflow:main.scrollWidth-main.clientWidth,
      wrappedButtons:controls.filter(node=>node.tagName==='BUTTON'&&node.scrollHeight>node.clientHeight+1).map(node=>node.textContent),
      outside:controls.filter(node=>{const r=node.getBoundingClientRect();return r.left<bounds.left-1||r.right>bounds.right+1}).map(node=>node.textContent),
      metricsOverflow:[...document.querySelectorAll('.metric')].some(node=>node.scrollWidth>node.clientWidth+1),
      heights:[...bar.querySelectorAll('button,input,select')].map(node=>node.getBoundingClientRect().height)};
  })()`)
}

test('small/high-DPI windows keep controls on one text line and preserve a usable log panel', {timeout:30000}, async()=>{
  const browser=await openBrowser(fixture,sizes[0])
  try {
    await browser.waitFor('document.querySelector(".bar select").options.length===1')
    for(const size of sizes) {
      await browser.setViewport(size)
      const result=await geometry(browser)
      assert.equal(result.width,size.width,'test must resize the CSS viewport, not just the shell')
      assert.deepEqual(result.wrappedButtons,[],`${size.width}px: toolbar text wraps inside 21px buttons`)
      assert.deepEqual(result.outside,[],`${size.width}px: clipped toolbar controls`)
      assert.ok(result.barOverflow<=1&&result.mainOverflow<=1,`${size.width}px: horizontal overflow`)
      assert.ok(result.panelHeight>=150,`${size.width}×${size.height}: log collapsed to ${result.panelHeight}px`)
      assert.equal(result.metricsOverflow,false,`${size.width}px: metric overflow`)
      assert.ok(result.heights.every(height=>Math.abs(height-21)<0.1),'control heights stay 21px')
      await browser.evaluate(`document.querySelector('.bar .certificate-policy input').click()`)
      const withWarning=await geometry(browser)
      assert.ok(withWarning.panelHeight>=150,'certificate warning must not collapse the log')
      await browser.evaluate(`document.querySelector('.bar .certificate-policy input').click()`)
    }
    assert.deepEqual(browser.exceptions,[])
  } finally {await browser.close()}
})

test('all workspace views and the AI drawer stay within the minimum desktop window', {timeout:30000}, async()=>{
  const browser=await openBrowser(fixture,{width:640,height:480})
  try {
    for(const label of ['生成','设置','反馈','日志']) {
      await browser.evaluate(`__click(${JSON.stringify(label)},document.querySelector('.workspace-nav'))`)
      const overflow=await browser.evaluate(`(() => {const node=[...document.querySelectorAll('.workspace-view')].find(node=>!node.hidden);return {scroll:node.scrollWidth,client:node.clientWidth}})()`)
      assert.ok(overflow.scroll<=overflow.client+1,`${label}: horizontal overflow ${JSON.stringify(overflow)}`)
    }
    await browser.evaluate(`__click('运行',document.querySelector('.workspace-nav'));__runEvent('failed');__commandEvent('failed');__click('AI 调整',document.querySelector('.case'))`)
    const drawer=await browser.evaluate(`(() => {const node=document.querySelector('.ai-drawer');return {width:node.getBoundingClientRect().width,scroll:node.scrollWidth,client:node.clientWidth}})()`)
    assert.equal(drawer.width,640)
    assert.ok(drawer.scroll<=drawer.client+1,'drawer must not overflow horizontally')
    assert.deepEqual(browser.exceptions,[])
  } finally {await browser.close()}
})
