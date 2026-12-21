import test from 'node:test'
import assert from 'node:assert/strict'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

test('log categories paginate newest-first, preserve individual page positions and never start repair jobs',{timeout:30000},async()=>{
  const browser=await openBrowser(fixture);const {evaluate:js,waitFor}=browser
  try {
    await js(`__pagedOperations=Array.from({length:45},(_,n)=>({id:'op-'+n,createdAt:'2030-01-01T00:00:00Z',status:'completed',action:'ai_adjust',summary:'operation record '+(n+1)}));
      __feedbackData.feedback=Array.from({length:23},(_,n)=>({id:'feedback-'+n,title:'Feedback '+(n+1),text:'feedback text '+(n+1),state:'pending',createdAt:'2030-01-01T00:00:00Z'}));
      __feedbackData.repairs=Array.from({length:22},(_,n)=>({id:'repair-'+n,state:n===21?'applied':'proposed',summary:'update record '+(n+1),feedbackIds:['feedback-'+n],files:[{path:'src/ui.js',original:'hidden source',updated:'hidden updated source'}],trigger:'manual',createdAt:'2030-01-01T00:00:00Z',validation:{syntax:'passed',build:'not-run',businessRegression:'not-run'}}))`)
    await openLogs(browser)
    assert.equal(await js('document.querySelector(".operation-logs-view h1").textContent'),'日志')
    assert.deepEqual(await js('[...document.querySelectorAll(".log-tabs [role=tab]")].map(node=>node.textContent)'),['操作日志','反馈记录','更新日志'])
    assert.match(await js('document.querySelector(".log-pagination [role=status]").textContent'),/共 45 条.*第 1 \/ 3 页/)
    assert.equal(await js('document.querySelector("[aria-label=用户操作日志]").textContent.split("\\n")[1]'),'operation record 45')
    await js(`__click('下一页',document.querySelector('.log-pagination'))`)
    await waitFor('document.querySelector(".log-pagination [role=status]").textContent.includes("第 2 / 3 页")')
    assert.equal(await js('document.querySelector("[aria-label=用户操作日志]").textContent.split("\\n")[1]'),'operation record 25')
    await js(`__click('末页',document.querySelector('.log-pagination'))`)
    await waitFor('document.querySelector(".log-pagination [role=status]").textContent.includes("第 3 / 3 页")')
    assert.equal(await js('document.querySelector("[aria-label=用户操作日志]").textContent.split("\\n")[1]'),'operation record 5')
    assert.equal(await js('[...document.querySelectorAll(".log-pagination button")].find(node=>node.textContent==="下一页").disabled'),true)
    await js(`__click('反馈记录',document.querySelector('.log-tabs'))`)
    await waitFor('document.querySelector(".log-pagination [role=status]").textContent.includes("共 23 条") && !document.querySelector(".log-tabs button").disabled')
    assert.match(await js('document.querySelector("[aria-label=反馈记录]").textContent'),/Feedback 23/)
    await js(`__click('下一页',document.querySelector('.log-pagination'))`)
    await waitFor('document.querySelector(".log-pagination [role=status]").textContent.includes("第 2 / 2 页")')
    assert.match(await js('document.querySelector("[aria-label=反馈记录]").textContent'),/Feedback 3/)
    assert.equal(await js('document.querySelector("[aria-label=反馈记录]").textContent.includes("Feedback 23")'),false)
    await js(`__click('更新日志',document.querySelector('.log-tabs'))`)
    await waitFor('document.querySelector(".log-pagination [role=status]").textContent.includes("共 22 条") && !document.querySelector(".log-tabs button").disabled')
    const updates=await js('document.querySelector("[aria-label=更新日志]").textContent')
    assert.match(updates,/已应用.*repair-21/)
    assert.match(updates,/待审阅（未应用）/)
    assert.match(updates,/修改文件：src\/ui.js/)
    assert.equal(updates.includes('hidden source'),false)
    assert.equal(updates.includes('hidden updated source'),false)
    await js(`__click('操作日志',document.querySelector('.log-tabs'))`)
    await waitFor('document.querySelector(".log-pagination [role=status]").textContent.includes("第 3 / 3 页") && !document.querySelector(".log-tabs button").disabled')
    await js(`__click('反馈记录',document.querySelector('.log-tabs'))`)
    await waitFor('document.querySelector(".log-pagination [role=status]").textContent.includes("第 2 / 2 页") && !document.querySelector(".log-tabs button").disabled')
    assert.equal(await js('__calls.some(c=>["ai_feedback_run","ai_feedback_apply","ai_feedback_rollback"].includes(c.command))'),false)
    assert.ok(await js('__calls.filter(c=>c.command==="ai_operation_list").every(c=>c.args.pageSize===20&&c.args.page>=1)'))
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('empty log pages disable navigation and refresh clamps a page after history shrinks',{timeout:20000},async()=>{
  const browser=await openBrowser(fixture);const {evaluate:js,waitFor}=browser
  try {
    await js(`__pagedOperations=[]`)
    await openLogs(browser)
    assert.match(await js('document.querySelector(".log-pagination [role=status]").textContent'),/共 0 条.*第 1 \/ 1 页/)
    assert.equal(await js('[...document.querySelectorAll(".log-pagination button")].every(node=>node.disabled)'),true)
    await js(`__pagedOperations=Array.from({length:45},(_,n)=>({action:'record',status:'completed',summary:'row '+n}));__click('刷新日志',document.querySelector('.operation-logs-view'))`)
    await waitFor('document.querySelector(".log-pagination [role=status]").textContent.includes("共 45 条") && !document.querySelector(".log-tabs button").disabled')
    await js(`__click('末页',document.querySelector('.log-pagination'))`)
    await waitFor('document.querySelector(".log-pagination [role=status]").textContent.includes("第 3 / 3 页")')
    await js(`__pagedOperations=__pagedOperations.slice(0,2);__click('刷新日志',document.querySelector('.operation-logs-view'))`)
    await waitFor('document.querySelector(".log-pagination [role=status]").textContent.includes("共 2 条")')
    assert.match(await js('document.querySelector(".log-pagination [role=status]").textContent'),/第 1 \/ 1 页/)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('loading locks log tabs and pagination so late responses cannot replace another category',{timeout:20000},async()=>{
  const mock=fixture+`const logFetch=window.fetch;window.fetch=async(url,options)=>{const response=await logFetch(url,options);if(__holdLogPage&&String(url).startsWith('http://127.0.0.1:14721/call')&&JSON.parse(options.body).command==='ai_operation_list')return new Promise(resolve=>__finishLogPage=()=>resolve(response));return response};window.__holdLogPage=false;`
  const browser=await openBrowser(mock);const {evaluate:js,waitFor}=browser
  try {
    await js(`__pagedOperations=Array.from({length:45},(_,n)=>({action:'record',status:'completed',summary:'row '+n}))`)
    await openLogs(browser)
    await js(`__holdLogPage=true;__click('下一页',document.querySelector('.log-pagination'))`)
    await waitFor('Boolean(window.__finishLogPage)')
    assert.equal(await js('[...document.querySelectorAll(".log-tabs button,.log-pagination button")].every(node=>node.disabled)'),true)
    assert.equal(await js('document.querySelector(".operation-logs-view [role=tabpanel]").getAttribute("aria-busy")'),'true')
    await js(`document.querySelectorAll('.log-tabs button')[1].click();__holdLogPage=false;__finishLogPage()`)
    await waitFor('!document.querySelector(".log-tabs button").disabled')
    assert.equal(await js('document.querySelector(".log-tabs [aria-selected=true]").textContent'),'操作日志')
    assert.match(await js('document.querySelector(".log-pagination [role=status]").textContent'),/第 2 \/ 3 页/)
    await js(`document.querySelector('.log-tabs [aria-selected=true]').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}))`)
    await waitFor('document.querySelector(".log-tabs [aria-selected=true]").textContent==="反馈记录" && !document.querySelector(".log-tabs button").disabled')
    assert.equal(await js('document.querySelector(".operation-logs-view [role=tabpanel]").getAttribute("aria-labelledby")'),'log-tab-feedback')
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})


test('pending update log opens the matching repair for review without applying it or losing feedback input',{timeout:20000},async()=>{
  const browser=await openBrowser(fixture+`__feedbackData.repairs=['repair-older','repair-latest'].map(id=>({id,state:'proposed',feedbackIds:[],summary:'主题颜色修改',files:[{path:'src/styles.css',original:'old',updated:'new'}],trigger:'manual',validation:{syntax:'not-run'}}));`)
  const {evaluate:js,waitFor}=browser
  try {
    await js(`__click('反馈');document.querySelector('[aria-label=用户反馈内容]').value='保留未提交反馈'`)
    await waitFor('document.querySelectorAll(".feedback-repair").length===2')
    await js(`document.querySelectorAll('.feedback-repair').forEach(row=>row.open=false)`)
    await openLogs(browser)
    await js(`__click('更新日志',document.querySelector('.log-tabs'))`)
    await waitFor('document.querySelector(".log-tabs [aria-selected=true]").textContent==="更新日志" && !document.querySelector(".log-tabs button").disabled')
    assert.match(await js('document.querySelector("[aria-label=更新日志]").textContent'),/尚未修改源码，页面不会变化/)
    await js(`document.querySelector('[aria-label="审阅修复方案 repair-older"]').click()`)
    await waitFor('!document.querySelector(".feedback-view").hidden && document.activeElement?.dataset.repairId==="repair-older"')
    assert.equal(await js('document.querySelector(".feedback-repair[data-repair-id=repair-older]").open'),true)
    assert.equal(await js('document.querySelector(".workspace-nav [aria-current=page]").textContent'),'反馈')
    assert.equal(await js('document.querySelector("[aria-label=用户反馈内容]").value'),'保留未提交反馈')
    assert.match(await js('document.querySelector(".feedback-repair[data-repair-id=repair-older]").textContent'),/尚未修改源码，页面不会变化/)
    await js(`window.confirm=()=>false;__click('应用到当前源码项目（需确认）',document.querySelector('.feedback-repair[data-repair-id=repair-older]'))`)
    assert.equal(await js('__feedbackData.repairs.find(item=>item.id==="repair-older").state'),'proposed')
    assert.equal(await js('__calls.some(c=>["ai_feedback_run","ai_feedback_apply","ai_feedback_rollback"].includes(c.command))'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('installed update log can open review but explains why the theme cannot change until a rebuilt app is installed',{timeout:20000},async()=>{
  const browser=await openBrowser(fixture+`__feedbackData.sourceReadOnly=true;__feedbackData.repairs=[{id:'repair-installed',state:'proposed',feedbackIds:[],summary:'红色主题方案',files:[],validation:{syntax:'not-run'},trigger:'manual'}];`)
  const {evaluate:js,waitFor}=browser
  try {
    await openLogs(browser)
    await js(`__click('更新日志',document.querySelector('.log-tabs'))`)
    await waitFor('document.querySelector(".log-tabs [aria-selected=true]").textContent==="更新日志" && !document.querySelector(".log-tabs button").disabled')
    await js(`document.querySelector('[aria-label="审阅修复方案 repair-installed"]').click()`)
    await waitFor('document.activeElement?.dataset.repairId==="repair-installed"')
    const row=await js('document.querySelector(".feedback-repair").textContent')
    assert.match(row,/安装版.*CSS.*源码项目.*重建.*安装/)
    assert.match(row,/页面不会变化/)
    assert.equal(await js('[...document.querySelectorAll(".feedback-repair button")].find(node=>node.textContent==="应用到当前源码项目（需确认）").disabled'),true)
    assert.equal(await js('__calls.some(c=>["ai_feedback_apply","ai_feedback_rollback"].includes(c.command))'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('review navigation reports a pruned repair without opening or applying another proposal',{timeout:20000},async()=>{
  const browser=await openBrowser(fixture+`__feedbackData.repairs=[{id:'repair-gone',state:'proposed',feedbackIds:[],summary:'过期方案',files:[],validation:{syntax:'not-run'},trigger:'manual'}];`)
  const {evaluate:js,waitFor}=browser
  try {
    await openLogs(browser)
    await js(`__click('更新日志',document.querySelector('.log-tabs'))`)
    await waitFor('Boolean(document.querySelector(\'[aria-label="审阅修复方案 repair-gone"]\')) && !document.querySelector(".log-tabs button").disabled')
    await js(`__feedbackData.repairs=[];document.querySelector('[aria-label="审阅修复方案 repair-gone"]').click()`)
    await waitFor('document.querySelector(".feedback-view .bad")?.textContent.includes("已不在保留记录中")')
    assert.equal(await js('document.querySelector(".feedback-view").hidden'),false)
    assert.equal(await js('document.querySelectorAll(".feedback-repair").length'),0)
    assert.equal(await js('__calls.some(c=>["ai_feedback_apply","ai_feedback_rollback"].includes(c.command))'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

async function openLogs(browser) {
  await browser.evaluate(`__click('日志',document.querySelector('.workspace-nav'))`)
  await browser.waitFor('document.querySelector(".operation-logs-view [aria-label=用户操作日志]").textContent.length>0 && !document.querySelector(".operation-logs-view button").disabled')
}

test('feedback and logs have independent tabs; switching preserves feedback inputs and never reads logs on the feedback page',{timeout:20000},async()=>{
  const browser=await openBrowser(fixture);const {evaluate:js,waitFor}=browser
  try {
    assert.deepEqual(await js('[...document.querySelectorAll(".workspace-nav button")].map(node=>node.textContent)'),['运行','生成','反馈','日志','设置'])
    await js(`__click('反馈')`)
    await waitFor('__calls.some(c=>c.command==="ai_feedback_list")')
    assert.equal(await js('__calls.some(c=>c.command==="ai_operation_list")'),false)
    assert.equal(await js('document.querySelector(".feedback-view [aria-label=用户操作日志]")'),null)
    await js(`document.querySelector('[aria-label=用户反馈内容]').value='保留未提交反馈';document.querySelector('.feedback-form input').value='未提交标题'`)
    await openLogs(browser)
    assert.equal(await js('document.querySelector(".feedback-view").hidden'),true)
    assert.equal(await js('document.querySelector(".operation-logs-view").hidden'),false)
    assert.equal(await js('document.querySelector(".workspace-nav [aria-current=page]").textContent'),'日志')
    assert.equal(await js('document.querySelector(".operation-logs-view [aria-label=用户反馈内容]")'),null)
    const count=await js('__calls.filter(c=>c.command==="ai_feedback_list").length')
    await js(`__click('刷新日志',document.querySelector('.operation-logs-view'))`)
    await waitFor('__calls.filter(c=>c.command==="ai_operation_list").length===2')
    assert.equal(await js('__calls.filter(c=>c.command==="ai_feedback_list").length'),count)
    await js(`__click('反馈')`)
    await waitFor('!document.querySelector(".feedback-view").hidden')
    assert.equal(await js('document.querySelector("[aria-label=用户反馈内容]").value'),'保留未提交反馈')
    assert.equal(await js('document.querySelector(".feedback-form input").value'),'未提交标题')
    assert.equal(await js('__calls.some(c=>c.command==="ai_feedback_create"||c.command==="ai_feedback_run")'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('log refresh safely renders metadata and failures stay on logs without clearing the last records or affecting feedback',{timeout:20000},async()=>{
  const mock=fixture+`const logsFetch=window.fetch;window.fetch=async(url,options)=>{if(window.__logsError&&String(url).startsWith('http://127.0.0.1:14721/call')&&JSON.parse(options.body).command==='ai_operation_list')return new Response(JSON.stringify({ok:false,error:'日志读取失败'}),{status:400});return logsFetch(url,options)};`
  const browser=await openBrowser(mock);const {evaluate:js,waitFor}=browser
  try {
    await js(`__operations.push({createdAt:'2026-12-16T12:00:00Z',action:'ai_adjust',status:'completed',spec:'cypress/e2e/home.cy.js',test:'首页',summary:'<img src=x onerror="window.__executed=true">'});__click('反馈')`)
    await waitFor('__calls.some(c=>c.command==="ai_feedback_list")')
    await js(`document.querySelector('[aria-label=用户反馈内容]').value='未提交反馈'`)
    await openLogs(browser)
    assert.match(await js('document.querySelector(".operation-logs-view [aria-label=用户操作日志]").textContent'),/ai_adjust/)
    assert.equal(await js('document.querySelector(".operation-logs-view img")'),null)
    assert.equal(await js('Boolean(window.__executed)'),false)
    assert.match(await js('document.querySelector(".operation-logs-view").textContent'),/本机日志目录：\/private\/feedback/)
    await js(`__logsError=true;__click('刷新日志',document.querySelector('.operation-logs-view'))`)
    await waitFor('document.querySelector(".operation-logs-view .bad")?.textContent.includes("日志读取失败")')
    assert.match(await js('document.querySelector(".operation-logs-view [aria-label=用户操作日志]").textContent'),/ai_adjust/)
    await js(`window.dispatchEvent(new CustomEvent('operation-log-error',{detail:'部分操作日志未写入'}))`)
    assert.match(await js('document.querySelector(".operation-logs-view .bad").textContent'),/部分操作日志未写入/)
    assert.equal(await js('document.querySelector(".feedback-view .bad")'),null)
    await js(`__click('反馈')`)
    assert.equal(await js('document.querySelector("[aria-label=用户反馈内容]").value'),'未提交反馈')
    await waitFor('![...document.querySelectorAll(".feedback-view button")].find(node=>node.textContent==="刷新反馈").disabled')
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})
