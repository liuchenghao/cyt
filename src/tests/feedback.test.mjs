import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'
test('installed app visibly keeps feedback repair proposals read-only',{timeout:20000},async()=>{
  const browser=await openBrowser(fixture+`__feedbackData.sourceReadOnly=true;__feedbackData.repairs=[{id:'repair-installed',state:'proposed',feedbackIds:[],summary:'Review only',files:[],validation:{syntax:'passed'},trigger:'manual'}];`)
  try {
    await browser.evaluate(`__click('反馈')`)
    await browser.waitFor('document.querySelector(".feedback-view .feedback-repair")')
    assert.match(await browser.evaluate('document.querySelector(".feedback-view").textContent'),/安装版可将匹配版本的 CSS 方案应用为本机样式覆盖/)
    assert.equal(await browser.evaluate('[...document.querySelectorAll(".feedback-view .feedback-repairs button")].every(button=>button.disabled)'),true)
    assert.equal(await browser.evaluate('__calls.some(c=>["ai_feedback_apply","ai_feedback_rollback"].includes(c.command))'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('disabled repair actions explain missing source selection and stale stylesheet baselines',{timeout:20000},async()=>{
  const browser=await openBrowser(fixture+`__feedbackData.installed=true;__feedbackData.sourceReadOnly=true;
    __feedbackData.repairs=[{id:'repair-blocked',state:'proposed',feedbackIds:[],sourceMatchesWorkspace:false,
      sourceApplyReason:'请选择源码项目，再重新生成该项目的方案。',styleApplyReason:'方案 CSS 与当前安装版本不一致，请针对当前版本重新生成。',
      files:[{path:'src/styles.css',original:'body{}',updated:'body{color:red}'}],validation:{syntax:'not-run'}}];`)
  try {
    await openFeedback(browser)
    assert.match(await browser.evaluate('document.querySelector(".feedback-repair").textContent'),/请选择源码项目/)
    assert.match(await browser.evaluate('document.querySelector(".feedback-repair").textContent'),/CSS 与当前安装版本不一致/)
    const buttons=await browser.evaluate('[...document.querySelectorAll(".feedback-repair button")].map(node=>({disabled:node.disabled,title:node.title}))')
    assert.equal(buttons.length,2)
    assert.ok(buttons.every(node=>node.disabled && node.title))
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('a matching bundled CSS repair remains applicable when its source workspace identity differs',{timeout:20000},async()=>{
  const browser=await openBrowser(fixture+`__feedbackData.installed=true;__feedbackData.sourceReadOnly=true;
    __feedbackData.repairs=[{id:'repair-style',state:'proposed',feedbackIds:[],sourceMatchesWorkspace:false,
      sourceApplyReason:'请选择源码项目，再重新生成该项目的方案。',styleApplyReason:'',
      files:[{path:'src/styles.css',original:'body{}',updated:'body{color:red}'}],validation:{syntax:'not-run'}}];`)
  try {
    await openFeedback(browser)
    await browser.evaluate(`__click('仅应用样式到本机',document.querySelector('.feedback-repair'))`)
    await browser.waitFor('document.querySelector("#ttt-installed-style-overrides")?.textContent.includes("color:red")')
    assert.equal(await browser.evaluate('__calls.some(c=>c.command==="ai_feedback_apply")'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('installed app applies reviewed safe CSS locally and rolls it back without applying JavaScript or Rust',{timeout:20000},async()=>{
  const browser=await openBrowser(fixture+`__feedbackData.installed=true;__feedbackData.sourceReadOnly=true;__feedbackData.sourceWorkspace=null;__feedbackData.repairs=[{id:'repair-theme',state:'proposed',feedbackIds:[],summary:'Change the accent color.',files:[{path:'src/styles.css',original:':root { --run: #aeb8f0; }',updated:':root { --run: #dc6262; }'}],validation:{syntax:'not-run'},trigger:'manual'}];`)
  const {evaluate:js,waitFor}=browser
  try {
    await openFeedback(browser)
    assert.match(await js('document.querySelector(".feedback-repair").textContent'),/样式无需验证/)
    assert.doesNotMatch(await js('document.querySelector(".feedback-repair").textContent'),/JavaScript 语法/)
    assert.equal(await js('document.querySelector(".feedback-view").textContent.includes("安装版目前只能查看方案")'),false)
    await js(`__click('仅应用样式到本机',document.querySelector('.feedback-repair'))`)
    await waitFor('document.querySelector("#ttt-installed-style-overrides")?.textContent.includes("#dc6262")')
    assert.equal(await js('__feedbackData.installedStyleRepairId'),'repair-theme')
    assert.equal(await js('__feedbackData.repairs[0].state'),'proposed')
    assert.equal(await js('__calls.some(c=>c.command==="ai_feedback_apply")'),false)
    await js(`__click('撤销本机样式',document.querySelector('.feedback-repair'))`)
    await waitFor('!document.querySelector("#ttt-installed-style-overrides")')
    assert.equal(await js('__feedbackData.installedStyleRepairId'),null)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('late startup style reads cannot overwrite confirmed CSS; the rendered accent changes and remains across refresh',{timeout:30000},async()=>{
  const desktopFixture=fixture+`
    __feedbackData.installed=true;__feedbackData.sourceReadOnly=true;
    __feedbackData.repairs=[{id:'repair-theme',state:'proposed',feedbackIds:[],files:[{path:'src/styles.css',original:':root{--run:#aeb8f0}',updated:':root{--run:#dc6262}.workspace-nav button.active{color:rgb(220,98,98)}'}],validation:{syntax:'not-run'}}];
    let initialStyle=true;
    window.__TAURI_INTERNALS__={transformCallback:()=>0,unregisterCallback(){},async invoke(command,args){
      if(command.startsWith('plugin:event|'))return 1;
      if(command==='plugin:dialog|message')return '确认';
      const packet=command==='feedback_command'?{command:args.command,args:args.request}:{command,args};
      if(packet.command==='ai_feedback_style_get'&&initialStyle){initialStyle=false;return new Promise(resolve=>{window.__finishBootStyle=()=>resolve({css:''})})}
      const response=await fetch('http://127.0.0.1:14721/call',{body:JSON.stringify(packet)});
      const result=await response.json();if(!result.ok)throw new Error(result.error);return result.data;
    }};
  `
  const browser=await openBrowser(desktopFixture),{evaluate:js,waitFor}=browser
  try {
    await openFeedback(browser)
    await js(`__click('仅应用样式到本机',document.querySelector('.feedback-repair'))`)
    await waitFor('getComputedStyle(document.querySelector(".workspace-nav .active")).color==="rgb(220, 98, 98)"')
    await js(`__finishBootStyle()`)
    await js(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`)
    assert.equal(await js('getComputedStyle(document.querySelector(".workspace-nav .active")).color'),'rgb(220, 98, 98)')
    await waitFor('![...document.querySelectorAll(".feedback-view button")].find(n=>n.textContent==="刷新反馈").disabled')
    await js(`__click('刷新反馈',document.querySelector('.feedback-view'))`)
    await waitFor('![...document.querySelectorAll(".feedback-view button")].find(n=>n.textContent==="刷新反馈").disabled')
    assert.equal(await js('getComputedStyle(document.querySelector(".workspace-nav .active")).color'),'rgb(220, 98, 98)')
    assert.equal(await js('document.querySelectorAll("#ttt-installed-style-overrides").length'),1)
    assert.equal(await js('__calls.some(c=>c.command==="ai_feedback_apply")'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

async function openFeedback(browser) {
  await browser.evaluate(`__click('反馈')`)
  await browser.waitFor('__calls.some(c=>c.command==="ai_feedback_list") && ![...document.querySelectorAll(".feedback-view button")].find(n=>n.textContent==="刷新反馈").disabled')
}

test('stale repair lists the changed files and regenerates the selected feedback without applying old source',{timeout:20000},async()=>{
  const browser=await openBrowser(fixture+`__feedbackData.installed=true;__feedbackData.feedback=[{id:'feedback-1',state:'pending',text:'Preserve the theme change.'}];
    __feedbackData.repairs=[{id:'repair-stale',state:'rolled-back',feedbackIds:['feedback-1'],files:[{path:'src/workspace.css',original:'old',updated:'reviewed'}],
      validation:{syntax:'not-run'},sourceChangedFiles:['src/workspace.css'],canRegenerate:true,sourceApplyReason:'源码已变化：src/workspace.css。请按当前源码重新生成方案。'}];`)
  const {evaluate:js,waitFor}=browser
  try {
    await openFeedback(browser)
    assert.equal(await js('document.querySelector(".feedback-repair button").disabled'),true)
    assert.match(await js('document.querySelector(".feedback-repair").textContent'),/src\/workspace\.css/)
    await browser.setViewport({width:540,height:480})
    const geometry=await js(`(()=>{const heading=document.querySelector('.feedback-repair > summary'),title=heading.querySelector('.feedback-repair-title'),r=heading.getBoundingClientRect(),t=title.getBoundingClientRect();return {count:heading.querySelectorAll('button').length,overflow:heading.scrollWidth-heading.clientWidth,titleWidth:t.width,inside:[...heading.querySelectorAll('button')].every(node=>{const b=node.getBoundingClientRect();return b.left>=t.right && b.right<=r.right+1})}})()`)
    assert.equal(geometry.count,3)
    assert.ok(geometry.inside && geometry.overflow<=1 && geometry.titleWidth>0,JSON.stringify(geometry))
    await js(`__click('按当前源码重新生成',document.querySelector('.feedback-repair > summary'))`)
    await waitFor('__calls.some(c=>c.command==="ai_feedback_run")')
    assert.deepEqual(await js('__calls.find(c=>c.command==="ai_feedback_run").args'),{feedbackIds:['feedback-1']})
    assert.equal(await js('__calls.some(c=>c.command==="ai_feedback_apply")'),false)
    await waitFor('document.querySelector(".feedback-repairs").textContent.includes("已排队")')
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

function nativeRepairFixture() {
  return fixture+`
    __feedbackData.sourceWorkspace='/source';
    __feedbackData.repairs=[{id:'repair-native',state:'rolled-back',feedbackIds:[],files:[{path:'src/ui.js',original:'old',updated:'reviewed'}],validation:{syntax:'passed'}}];
    window.__nativeDialogs=[];
    window.__webConfirmCalls=0;window.confirm=()=>{window.__webConfirmCalls++;return false};
    window.__TAURI_INTERNALS__={transformCallback:()=>0,unregisterCallback(){},async invoke(command,args){
      if(command.startsWith('plugin:event|'))return 1;
      if(command==='plugin:dialog|message') {window.__nativeDialogs.push(args);return new Promise((resolve,reject)=>{window.__finishNativeDialog=resolve;window.__failNativeDialog=reject})}
      const packet=command==='feedback_command'?{command:args.command,args:args.request}:{command,args};
      if(packet.command==='ai_feedback_apply'&&window.__applyError)throw new Error('源码已被修改，请保留当前修改并重新生成方案。');
      const response=await fetch('http://127.0.0.1:14721/call',{body:JSON.stringify(packet)});
      const result=await response.json();if(!result.ok)throw new Error(result.error);return result.data;
    }};`
}

test('desktop repair uses native confirmation when WebView confirm returns false and reports cancellation beside the repair',{timeout:30000},async()=>{
  const browser=await openBrowser(nativeRepairFixture()),{evaluate:js,waitFor}=browser
  try {
    await openFeedback(browser)
    await js(`__click('应用到所选源码项目（需确认）',document.querySelector('.feedback-repair > summary'))`)
    assert.equal(await js('__nativeDialogs.length'),1,'click must open the native confirmation dialog')
    assert.equal(await js('__webConfirmCalls'),0)
    assert.equal(await js('__calls.some(c=>c.command==="ai_feedback_apply")'),false)
    assert.equal(await js('document.querySelector(".feedback-repair button").disabled'),true)
    await js(`__finishNativeDialog('取消')`)
    await waitFor('!document.querySelector(".feedback-repair button").disabled')
    assert.match(await js('document.querySelector(".feedback-repair").textContent'),/已取消/)
    assert.equal(await js('__calls.some(c=>c.command==="ai_feedback_apply")'),false)
    await js(`__click('应用到所选源码项目（需确认）',document.querySelector('.feedback-repair > summary'))`)
    await waitFor('__nativeDialogs.length===2')
    await js(`__finishNativeDialog('确认')`)
    await waitFor('__feedbackData.repairs[0].state==="applied" && !document.querySelector(".feedback-repair button").disabled')
    assert.match(await js('document.querySelector(".feedback-repair").textContent'),/方案已写入/)
    await js(`__click('回滚源码修改',document.querySelector('.feedback-repair > summary'))`)
    await waitFor('__nativeDialogs.length===3')
    await js(`__finishNativeDialog('确认')`)
    await waitFor('__feedbackData.repairs[0].state==="rolled-back" && !document.querySelector(".feedback-repair button").disabled')
    assert.match(await js('document.querySelector(".feedback-repair").textContent'),/已回滚源码修改/)
    assert.equal(await js('__webConfirmCalls'),0)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('desktop repair shows dialog and apply failures beside the repair and restores its button for retry',{timeout:30000},async()=>{
  const browser=await openBrowser(nativeRepairFixture()),{evaluate:js,waitFor}=browser
  try {
    await openFeedback(browser)
    await js(`__click('应用到所选源码项目（需确认）',document.querySelector('.feedback-repair > summary'))`)
    assert.equal(await js('__nativeDialogs.length'),1)
    await js(`__failNativeDialog(new Error('确认窗口未能打开，请重试'))`)
    await waitFor('!document.querySelector(".feedback-repair button").disabled')
    assert.match(await js('document.querySelector(".feedback-repair .form-notice.bad").textContent'),/确认窗口未能打开/)
    await js(`window.__applyError=true;__click('应用到所选源码项目（需确认）',document.querySelector('.feedback-repair > summary'))`)
    await waitFor('__nativeDialogs.length===2')
    await js(`__finishNativeDialog('确认')`)
    await waitFor('!document.querySelector(".feedback-repair button").disabled')
    assert.match(await js('document.querySelector(".feedback-repair .form-notice.bad").textContent'),/源码已被修改/)
    assert.equal(await js('document.querySelector(".feedback-repair").open'),true)
    assert.equal(await js('document.querySelector(".feedback-repair .form-notice.bad").getClientRects().length>0'),true)
    assert.equal(await js('__feedbackData.repairs[0].state'),'rolled-back')
    await js(`__click('刷新反馈',document.querySelector('.feedback-view'))`)
    await waitFor('![...document.querySelectorAll(".feedback-view button")].find(node=>node.textContent==="刷新反馈").disabled')
    assert.equal(await js('document.querySelector(".feedback-repair").open'),true)
    assert.match(await js('document.querySelector(".feedback-repair .form-notice.bad").textContent'),/源码已被修改/)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('desktop local styles use native confirmation for application and rollback',{timeout:30000},async()=>{
  const browser=await openBrowser(nativeRepairFixture()+`__feedbackData.installed=true;__feedbackData.sourceWorkspace=null;__feedbackData.sourceReadOnly=true;__feedbackData.repairs[0].files=[{path:'src/styles.css',original:'body{}',updated:'body{color:red}'}];`),{evaluate:js,waitFor}=browser
  try {
    await openFeedback(browser)
    await js(`__click('仅应用样式到本机',document.querySelector('.feedback-repair > summary'))`)
    assert.equal(await js('__nativeDialogs.length'),1)
    assert.equal(await js('__calls.some(c=>c.command==="ai_feedback_style_apply")'),false)
    await js(`__finishNativeDialog('确认')`)
    await waitFor('Boolean(document.querySelector("#ttt-installed-style-overrides")) && !document.querySelector(".feedback-repair button[data-local-style]").disabled')
    await js(`__click('撤销本机样式',document.querySelector('.feedback-repair > summary'))`)
    await waitFor('__nativeDialogs.length===2')
    await js(`__finishNativeDialog('确认')`)
    await waitFor('!document.querySelector("#ttt-installed-style-overrides") && !document.querySelector(".feedback-repair button[data-local-style]").disabled')
    assert.equal(await js('__webConfirmCalls'),0)
    assert.equal(await js('__calls.some(c=>c.command==="ai_feedback_apply")'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('rolled-back repairs show inline apply actions and can apply, roll back and apply again without toggling disclosure',{timeout:30000},async()=>{
  const browser=await openBrowser(fixture+`__feedbackData.installed=true;__feedbackData.sourceWorkspace='/source';
    __feedbackData.repairs=[{id:'repair-repeat',state:'rolled-back',feedbackIds:[],summary:'Review the color change.',
      files:[{path:'src/styles.css',original:'body{}',updated:'body{color:red}'}],validation:{syntax:'not-run'}}];`)
  const {evaluate:js,waitFor}=browser
  try {
    await openFeedback(browser)
    const apply='应用到所选源码项目（需确认）'
    assert.equal(await js(`Boolean([...document.querySelectorAll('.feedback-repair > summary button')].find(node=>node.textContent===${JSON.stringify(apply)}))`),true)
    for(const size of [{width:960,height:640},{width:640,height:480},{width:540,height:480}]) {
      await browser.setViewport(size)
      const geometry=await js(`(()=>{const heading=document.querySelector('.feedback-repair > summary'),title=heading.querySelector('.feedback-repair-title'),buttons=[...heading.querySelectorAll('button')];const t=title.getBoundingClientRect(),h=heading.getBoundingClientRect();return {sameLine:buttons.every(node=>{const r=node.getBoundingClientRect();return Math.abs((r.top+r.bottom)/2-(t.top+t.bottom)/2)<2 && r.left>=t.right && r.right<=h.right+1}),overflow:heading.scrollWidth-heading.clientWidth}})()`)
      assert.equal(geometry.sameLine,true,JSON.stringify({size,...geometry}))
      assert.ok(geometry.overflow<=1)
    }
    await js(`window.confirm=()=>false;__click(${JSON.stringify(apply)},document.querySelector('.feedback-repair'))`)
    await waitFor('!document.querySelector(".feedback-repair button").disabled')
    assert.equal(await js('document.querySelector(".feedback-repair").open'),false)
    assert.equal(await js('__calls.some(c=>c.command==="ai_feedback_apply")'),false)
    await js(`window.confirm=()=>true;__click(${JSON.stringify(apply)},document.querySelector('.feedback-repair'))`)
    await waitFor('__feedbackData.repairs[0].state==="applied" && !document.querySelector(".feedback-repair button").disabled')
    await js(`__click('回滚源码修改',document.querySelector('.feedback-repair > summary'))`)
    await waitFor('__feedbackData.repairs[0].state==="rolled-back" && Boolean(document.querySelector(".feedback-repair > summary button")) && !document.querySelector(".feedback-repair button").disabled')
    await js(`__click(${JSON.stringify(apply)},document.querySelector('.feedback-repair > summary'))`)
    await waitFor('__feedbackData.repairs[0].state==="applied"')
    assert.equal(await js('__calls.filter(c=>c.command==="ai_feedback_apply").length'),2)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('feedback submission, local 20:00 switch, manual repair, reviewed apply and rollback are visible and do not execute proposal code',{timeout:30000},async()=>{
  const browser=await openBrowser(fixture);const {evaluate:js,waitFor}=browser
  try {
    await openFeedback(browser)
    assert.equal(await js('document.querySelector("[aria-label=每天20点处理反馈]").checked'),true)
    await js(`document.querySelector('[aria-label=用户反馈内容]').value='生成页按钮不对齐，请保留21px高度';__click('提交反馈',document.querySelector('.feedback-view'))`)
    await waitFor('document.querySelector(".feedback-entries").textContent.includes("生成页按钮")')
    assert.equal(await js('document.querySelector("[aria-label=用户反馈内容]").value'),'')
    await waitFor('!document.querySelector("[aria-label=每天20点处理反馈]").disabled')
    await js(`document.querySelector('[aria-label=每天20点处理反馈]').click()`)
    await waitFor('__calls.some(c=>c.command==="ai_feedback_config"&&c.args.enabled===false)')
    await waitFor('![...document.querySelectorAll(".feedback-view button")].find(n=>n.textContent==="立即使用 AI 处理").disabled')
    await js(`__click('立即使用 AI 处理',document.querySelector('.feedback-view'))`)
    await waitFor('document.querySelector(".feedback-repairs").textContent.includes("已排队")')
    assert.equal(await js('[...document.querySelectorAll(".feedback-view button")].find(n=>n.textContent==="立即使用 AI 处理").disabled'),true)
    await js(`Object.assign(__feedbackData.repairs[0],{state:'proposed',summary:'调整按钮布局',files:[{path:'src/ui.js',original:'old',updated:'<img src=x onerror="window.__executed=true">'}],validation:{syntax:'passed'}});__emit({event:'ai-feedback-event',data:{id:'repair-1',state:'proposed'}})`)
    await waitFor('document.querySelector(".feedback-repairs").textContent.includes("待审阅")')
    assert.equal(await js('document.querySelector(".feedback-repairs img")===null'),true)
    assert.equal(await js('Boolean(window.__executed)'),false)
    await js(`__click('应用到当前源码项目（需确认）',document.querySelector('.feedback-view'))`)
    await waitFor('__calls.some(c=>c.command==="ai_feedback_apply")')
    assert.deepEqual(await js('__calls.find(c=>c.command==="ai_feedback_apply").args'),{repairId:'repair-1'})
    await waitFor('document.querySelector(".feedback-repairs").textContent.includes("已应用")')
    await js(`__click('回滚源码修改',document.querySelector('.feedback-view'))`)
    await waitFor('document.querySelector(".feedback-repairs").textContent.includes("已回滚")')
    assert.equal(await js('Boolean(window.__executed)'),false)
    assert.deepEqual(browser.exceptions,[])
  } finally {await browser.close()}
})

test('operation history includes AI case-adjustment context and completion without full specs, DOM or API key payloads',{timeout:30000},async()=>{
  const browser=await openBrowser(fixture);const {evaluate:js,waitFor}=browser
  try {
    await js(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length===1')
    await js(`__runEvent('failed');__commandEvent('failed');__click('AI 调整',document.querySelector('.case'));document.querySelector('.ai-drawer [aria-label=用例说明]').value='修正首页标题断言';__submit(document.querySelector('.ai-drawer'))`)
    await waitFor('!document.querySelector(".ai-drawer .proposal").hidden')
    await waitFor('__operations.some(item=>item.action==="ai_adjust"&&item.status==="completed")')
    const log=await js('__operations.find(item=>item.action==="ai_adjust"&&item.status==="started")')
    assert.equal(log.spec,'cypress/e2e/home.cy.js')
    assert.equal(log.test,'首页 / case')
    assert.match(log.instructionSummary,/修正首页标题断言/)
    assert.equal('sourceOverride' in log,false)
    assert.equal('pageContext' in log,false)
    assert.ok(await js('__operations.some(item=>item.action==="ai.model")'))
    await js(`__click('日志',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector("[aria-label=用户操作日志]").textContent.includes("ai_adjust")')
    assert.match(await js('document.querySelector("[aria-label=用户操作日志]").textContent'),/首页 \/ case/)
    assert.deepEqual(browser.exceptions,[])
  } finally {await browser.close()}
})

test('unresponsive operation persistence does not block opening a project',{timeout:15000},async()=>{
  const hanging=fixture+`const originalCommandFetch=window.fetch;window.fetch=async(url,options)=>{if(String(url).startsWith('http://127.0.0.1:14721/call')&&JSON.parse(options.body).command==='ai_operation_record')return new Promise(()=>{});return originalCommandFetch(url,options)};`
  const browser=await openBrowser(hanging)
  try {
    await browser.evaluate(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await browser.waitFor('document.querySelectorAll(".spec input").length===1')
    assert.equal(await browser.evaluate('document.querySelector("[aria-label=项目目录]").value'),'/project')
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('failure to write operation history never prevents the original user command or reports its outcome as success',{timeout:30000},async()=>{
  const unavailable=fixture+`const auditFetch=window.fetch;window.fetch=async(url,options)=>{if(String(url).startsWith('http://127.0.0.1:14721/call')&&JSON.parse(options.body).command==='ai_operation_record')return new Response(JSON.stringify({ok:false,error:'只读日志目录'}),{status:400});return auditFetch(url,options)};`
  const browser=await openBrowser(unavailable);const {evaluate:js,waitFor}=browser
  try {
    await js(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length===1')
    assert.equal(await js('document.querySelector("[aria-label=项目目录]").value'),'/project')
    assert.deepEqual(browser.exceptions,[])
  } finally {await browser.close()}
})
