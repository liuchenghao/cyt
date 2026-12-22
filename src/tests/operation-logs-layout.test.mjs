import test from 'node:test'
import assert from 'node:assert/strict'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

const records = `__pagedOperations=Array.from({length:45},(_,n)=>({id:'op-'+n,createdAt:'2030-01-01T00:00:00Z',status:'completed',action:'ai_adjust',summary:'日志内容 '+n+' '+('长文本 '.repeat(60))}));
__feedbackData.feedback=Array.from({length:25},(_,n)=>({id:'feedback-'+n,title:'反馈 '+n,text:'反馈详情 '.repeat(70),state:'pending'}));
__feedbackData.repairs=Array.from({length:25},(_,n)=>({id:'repair-'+n,state:'proposed',summary:'更新详情 '.repeat(50),files:['src/ui.js'],feedbackIds:[],validation:{syntax:'passed'}}));`

async function openLogs(browser) {
  await browser.evaluate(records + `__click('日志',document.querySelector('.workspace-nav'))`)
  await browser.waitFor('document.querySelector(".log-pagination").textContent.includes("共 45 条") && !document.querySelector(".log-tabs button").disabled')
}

async function geometry(browser) {
  return browser.evaluate(`(() => {
    const root=document.querySelector('.operation-logs-view'), panel=root.querySelector('.log-history'), list=root.querySelector('.log-entries'), pager=root.querySelector('.log-pagination');
    const rect=node=>{const r=node.getBoundingClientRect(); return {top:r.top,bottom:r.bottom,height:r.height,left:r.left,right:r.right}};
    return {root:rect(root),panel:rect(panel),list:rect(list),pager:rect(pager),tabs:rect(root.querySelector('.log-tabs')),
      refresh:rect([...root.querySelectorAll('button')].find(node=>node.textContent==='刷新日志')),
      rootOverflow:root.scrollHeight-root.clientHeight,horizontalOverflow:root.scrollWidth-root.clientWidth,
      listOverflow:list.scrollHeight-list.clientHeight,scrollTop:list.scrollTop,tabIndex:list.tabIndex};
  })()`)
}

test('log list fills remaining window height and scrolls independently while pagination stays visible', { timeout: 30000 }, async () => {
  const browser=await openBrowser(fixture,{width:1440,height:1000})
  try {
    await openLogs(browser)
    let previous
    for(const size of [{width:1440,height:1000},{width:1440,height:640},{width:960,height:640},{width:960,height:480},{width:800,height:600},{width:700,height:480},{width:640,height:480},{width:540,height:480}]) {
      await browser.setViewport(size)
      const value=await geometry(browser)
      assert.ok(value.panel.bottom<=value.root.bottom+1, `${size.width}×${size.height}: log card stays inside the page`)
      assert.ok(value.pager.top>=value.panel.top && value.pager.bottom<=value.root.bottom+1, `${size.width}×${size.height}: pagination remains visible`)
      assert.ok(value.list.height>0, `${size.width}×${size.height}: list retains usable height`)
      assert.ok(value.list.bottom<=value.pager.top, 'only the list scrolls above pagination')
      assert.ok(value.rootOverflow<=1, `${size.width}×${size.height}: no whole-page vertical scroll`)
      assert.ok(value.horizontalOverflow<=1, `${size.width}px: no horizontal clipping`)
      assert.ok(value.listOverflow>0, 'long entries must scroll inside the list')
      assert.equal(value.tabIndex,0,'the scroll area supports keyboard focus')
      if(previous && size.width===previous.size.width)assert.ok(value.list.height<previous.value.list.height,'list shrinks with window height')
      previous={size,value}
      await browser.evaluate(`document.querySelector('.log-entries').scrollTop=document.querySelector('.log-entries').scrollHeight`)
      const scrolled=await geometry(browser)
      assert.ok(scrolled.scrollTop>0)
      assert.equal(scrolled.pager.top,value.pager.top,'pagination does not move when the list scrolls')
      assert.equal(scrolled.tabs.top,value.tabs.top,'tabs do not move when the list scrolls')
      assert.equal(scrolled.refresh.top,value.refresh.top,'refresh stays visible')
      await browser.evaluate(`window.dispatchEvent(new CustomEvent('operation-log-error',{detail:'部分操作日志未写入。'.repeat(30)}))`)
      const withError=await geometry(browser)
      assert.ok(withError.list.height>0 && withError.pager.bottom<=withError.root.bottom+1, `${size.width}×${size.height}: audit warnings must not hide the log list or pagination: ${JSON.stringify(withError)}`)
      await browser.evaluate(`window.dispatchEvent(new CustomEvent('operation-log-error',{detail:''}))`)
    }
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('all log categories keep pagination outside scrolling, page changes reset the list and empty records keep full height', { timeout: 30000 }, async()=>{
  const browser=await openBrowser(fixture,{width:960,height:640})
  try {
    await openLogs(browser)
    for(const label of ['操作日志','反馈记录','更新日志']) {
      await browser.evaluate(`__click(${JSON.stringify(label)},document.querySelector('.log-tabs'))`)
      await browser.waitFor(`document.querySelector('.log-tabs [aria-selected=true]').textContent===${JSON.stringify(label)} && !document.querySelector('.log-tabs button').disabled`)
      await browser.evaluate(`document.querySelector('.log-entries').scrollTop=document.querySelector('.log-entries').scrollHeight`)
      assert.ok((await geometry(browser)).scrollTop>0)
      await browser.evaluate(`__click('下一页',document.querySelector('.log-pagination'))`)
      await browser.waitFor('document.querySelector(".log-pagination").textContent.includes("第 2 /") && !document.querySelector(".log-tabs button").disabled')
      assert.equal((await geometry(browser)).scrollTop,0,'a new page starts at its newest entry')
      assert.ok((await geometry(browser)).pager.bottom<=640)
    }
    const filled=await geometry(browser)
    await browser.evaluate(`__pagedOperations=[];__click('操作日志',document.querySelector('.log-tabs'))`)
    await browser.waitFor('document.querySelector(".log-pagination").textContent.includes("共 0 条") && !document.querySelector(".log-tabs button").disabled')
    const empty=await geometry(browser)
    assert.equal(empty.panel.height,filled.panel.height,'empty records still fill the available page')
    assert.equal(empty.pager.top,filled.pager.top)
    assert.equal(empty.scrollTop,0)
    assert.equal(await browser.evaluate('[...document.querySelectorAll(".log-pagination button")].every(node=>node.disabled)'),true)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})
