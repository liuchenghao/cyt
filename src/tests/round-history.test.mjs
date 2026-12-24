import test from 'node:test'
import assert from 'node:assert/strict'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

const source="it('首页 / case',()=>{cy.visit('/');cy.get('#login').should('have.attr','href','https://passport.example.test')})"
const updated=source.replace("cy.get('#login').should","cy.get('#login').should('be.visible').should")
const historyFixture=fixture+`(() => {
  const fetch=window.fetch;window.__diskSource=${JSON.stringify(source)};
  window.fetch=async(url,options)=>{
    const response=await fetch(url,options);
    if(!String(url).startsWith('http://127.0.0.1:14721/call'))return response;
    const {command,args}=JSON.parse(options.body),body=await response.json();
    if(command==='run_specs') {
      const request=args.request,spec=request.specs[0],content=request.overrides[spec] || __diskSource;
      const raw={round:request.round,runId:request.runId,summary:body.data,evidence:{specs:[{path:spec,content}],events:[]}};
      body.data.report={reportId:'report-'+request.round,directory:'/project/reports/'+request.round,files:[
        {path:'/project/reports/'+request.round+'/report.md',mime:'text/markdown',content:'# 第 '+request.round+' 轮报告'},
        {path:'/project/reports/'+request.round+'/evidence.json',mime:'application/json',content:JSON.stringify(raw)}]};
    }
    if(command==='ai_report_batch')body.data={reportId:'aggregate',directory:'/project/reports/all',files:[{path:'report.md',mime:'text/markdown',content:'# 全部轮次报告'}]};
    if(command==='ai_adjust')body.data={proposalId:'iteration-1',specPath:'cypress/e2e/home.cy.js',summary:'原预期保留，增加可见性检查',original:__diskSource,updated:${JSON.stringify(updated)},pageScript:'',validation:{ok:true,tests:['首页 / case']}};
    return new Response(JSON.stringify(body),{status:response.status});
  };
})();`

test('round tabs synchronize historical specs, script versions, reports and iteration without overwriting previous rounds',{timeout:30000},async()=>{
  const browser=await openBrowser(historyFixture,{width:1280,height:900}),{evaluate:js,waitFor}=browser
  const clickTab=(scope,round)=>js(`document.querySelector('${scope} [data-round="${round}"]').click()`)
  try {
    await js(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length===1')
    await js(`__click('运行',document.querySelector('.bar'))`)
    await waitFor('__calls.filter(call=>call.command==="run_specs").length===1')
    assert.equal(await js('document.querySelector(".result-round-tabs [role=tab]").disabled'),true)
    await js(`__runEvent('failed');__commandEvent('failed','assertion','should "have.attr", "href", "https://passport.example.test"');__finishRun({passed:0,failed:1,cancelled:false,tests:[{spec:'cypress/e2e/home.cy.js',name:'首页 / case',status:'failed',error:'登录入口需要核验'}]})`)
    await waitFor('!document.querySelector(".result-round-tabs [role=tab]").disabled')
    await clickTab('.source-round-tabs',1)
    assert.equal(await js('document.querySelector(".result-round-tabs [aria-selected=true]").dataset.round'),'1')
    assert.equal(await js('document.querySelector(".spec input").disabled'),true)
    assert.match(await js('document.querySelector(".panel .artifacts-view").textContent'),/第 1 轮报告/)
    await js(`document.querySelector('.round-iteration').open=true;document.querySelector('[aria-label=本轮探索记录]').value='实际点击后打开登录弹窗，重放待核验';__click('根据本轮报告迭代',document.querySelector('.round-iteration'))`)
    await waitFor('Boolean(document.querySelector(".round-proposals .proposal"))')
    const request=await js('__calls.find(call=>call.command==="ai_adjust").args.request')
    assert.equal(request.reportId,'report-1');assert.match(request.explorationNotes,/登录弹窗/)
    assert.equal(await js('__calls.filter(call=>call.command==="run_specs").length'),1,'generation does not silently execute another round')
    await js(`__click('叠加调整（不改源文件）',document.querySelector('.round-proposals'))`)
    await waitFor('document.querySelector(".round-proposals").textContent.includes("已在内存中叠加")')
    await clickTab('.result-round-tabs','current')
    assert.match(await js('document.querySelector(".spec-version").textContent'),/下轮生效/)
    await js(`__click('运行',document.querySelector('.bar'))`)
    await waitFor('__calls.filter(call=>call.command==="run_specs").length===2')
    const second=await js('__calls.filter(call=>call.command==="run_specs")[1].args.request')
    assert.equal(second.round,2);assert.equal(second.overrides['cypress/e2e/home.cy.js'],updated)
    await js(`__runEvent('passed');__finishRun({passed:1,failed:0,cancelled:false,tests:[{spec:'cypress/e2e/home.cy.js',name:'首页 / case',status:'passed'}]})`)
    await waitFor('!document.querySelector(".result-round-tabs [role=tab]").disabled')
    assert.equal(await js('document.querySelectorAll(".case").length'),2)
    await clickTab('.result-round-tabs',2)
    assert.equal(await js('document.querySelector(".source-round-tabs [aria-selected=true]").dataset.round'),'2')
    assert.match(await js('document.querySelector(".panel .artifacts-view").textContent'),/第 2 轮报告/)
    assert.equal(await js('document.querySelector(".round-source .source-code").textContent'),updated)
    assert.equal(await js('document.querySelector(".metric b").textContent'),'1')
    assert.equal(await js(`document.querySelector('.group[data-round="1"]').hidden`),true)
    await clickTab('.result-round-tabs',1)
    assert.equal(await js('document.querySelector(".round-source .source-code").textContent'),source)
    assert.match(await js(`document.querySelector('.group[data-round="1"] .case').textContent`),/失败/)
    assert.equal(await js('document.querySelectorAll(".case.passed").length'),1)
    await clickTab('.source-round-tabs','current')
    assert.equal(await js('document.documentElement.scrollWidth>innerWidth'),false)
    const batch=await js('(()=>{const calls=__calls.filter(call=>call.command==="ai_report_batch");return calls[calls.length-1].args.request})()')
    assert.deepEqual(batch.reportIds,['report-1','report-2']);assert.equal(batch.requestedRounds,2)
    await js(`__click('重置',document.querySelector('.bar'))`)
    assert.equal(await js('document.querySelectorAll(".result-round-tabs [role=tab]").length'),1)
    assert.equal(await js('document.querySelector(".spec input").checked'),true)
    assert.deepEqual(browser.exceptions,[])
  }finally {await browser.close()}
})

test('different round scopes and interrupted reports stay separate; keyboard switching, cancellation and project reset preserve the correct state',{timeout:30000},async()=>{
  const twoSpecs=historyFixture+`(() => {const fetch=window.fetch;window.fetch=async(url,options)=>{
    const response=await fetch(url,options);if(!String(url).startsWith('http://127.0.0.1:14721/call'))return response;
    const request=JSON.parse(options.body),body=await response.json();
    if(request.command==='open_project')body.data.specs=['cypress/e2e/home.cy.js','cypress/e2e/other.cy.js'];
    return new Response(JSON.stringify(body),{status:response.status});
  }} )();`
  const browser=await openBrowser(twoSpecs,{width:1100,height:850}),{evaluate:js,waitFor}=browser
  try {
    await js(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length===2')
    await js(`document.querySelector('.spec input[value="cypress/e2e/other.cy.js"]').click();__click('运行',document.querySelector('.bar'))`)
    await waitFor('__calls.filter(call=>call.command==="run_specs").length===1')
    await js(`__finishRun({passed:1,failed:0,cancelled:false,tests:[{spec:'cypress/e2e/home.cy.js',name:'首页 / case',status:'passed'}]})`)
    await waitFor('!document.querySelector(".result-round-tabs [role=tab]").disabled')
    await js(`document.querySelector('.source-round-tabs [data-round="1"]').click()`)
    assert.deepEqual(await js('[...document.querySelectorAll(".spec input")].map(input=>input.value)'),['cypress/e2e/home.cy.js'])
    await js(`document.querySelector('.result-round-tabs [data-round="current"]').click()`)
    assert.equal(await js(`document.querySelector('.spec input[value="cypress/e2e/other.cy.js"]').checked`),false)
    await js(`for(const input of document.querySelectorAll('.spec input'))input.click();__click('运行',document.querySelector('.bar'))`)
    await waitFor('__calls.filter(call=>call.command==="run_specs").length===2')
    await js(`__finishRun({passed:0,failed:0,cancelled:false,tests:[],interruption:'browser disconnected'})`)
    await waitFor('document.querySelector(".status").textContent==="已中断"')
    await js(`document.querySelector('.result-round-tabs [data-round="2"]').click()`)
    assert.deepEqual(await js('[...document.querySelectorAll(".spec input")].map(input=>input.value)'),['cypress/e2e/other.cy.js'])
    assert.equal(await js('document.querySelector(".metric b").textContent'),'0')
    assert.equal(await js('document.querySelector(".status").textContent'),'已中断')
    await js(`const tab=document.querySelector('.result-round-tabs [data-round="2"]');tab.focus();tab.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}))`)
    assert.equal(await js('document.querySelector(".result-round-tabs [aria-selected=true]").dataset.round'),'1')
    assert.equal(await js('document.querySelector(".status").textContent'),'已通过')
    await js(`document.querySelector('.result-round-tabs [data-round="2"]').click();document.querySelector('.round-iteration').open=true;__holdAi=true;__click('根据本轮报告迭代',document.querySelector('.round-iteration'))`)
    await waitFor('Boolean(window.__finishAi)')
    assert.equal(await js('document.querySelector(".source-round-tabs [role=tab]").disabled'),true)
    await js(`__click('取消迭代',document.querySelector('.round-iteration'));__finishAi(__proposal)`)
    await waitFor('!document.querySelector(".source-round-tabs [role=tab]").disabled')
    assert.equal(await js('document.querySelectorAll(".round-proposals .proposal").length'),0)
    assert.equal(await js('__calls.filter(call=>call.command==="run_specs").length'),2)
    await js(`document.querySelector('.source-round-tabs [data-round="current"]').click();document.querySelector('[aria-label=项目目录]').value='/another-project';__click('打开')`)
    await waitFor('document.querySelectorAll(".source-round-tabs [role=tab]").length===1')
    assert.equal(await js('document.querySelectorAll(".case").length'),0)
    assert.equal(await js('document.querySelector(".metric b").textContent'),'0')
    assert.deepEqual(browser.exceptions,[])
  }finally {await browser.close()}
})

test('round arrows reveal the selected round without scrollbars and expanded evidence stays above iteration content',{timeout:30000},async()=>{
  const longEvidenceFixture=historyFixture+`(() => {const fetch=window.fetch;window.fetch=async(url,options)=>{
    const response=await fetch(url,options);if(!String(url).startsWith('http://127.0.0.1:14721/call'))return response;
    const request=JSON.parse(options.body),body=await response.json();
    if(request.command==='run_specs') {
      const file=body.data.report.files.find(file=>file.mime==='application/json'),raw=JSON.parse(file.content);
      raw.evidence.events=Array.from({length:30},(_,index)=>({id:index,phase:'command',status:'passed',command:'should "have.attr", "href", "https://passport.example.test"',detail:'原始证据记录'}));
      file.content=JSON.stringify(raw,null,2);
      file.path='/Users/test/company/workspace/projects/baidu-home-tests/reports/round-'+request.args.request.round+'/evidence.json';
    }
    return new Response(JSON.stringify(body),{status:response.status});
  }} )();`
  const browser=await openBrowser(longEvidenceFixture,{width:1000,height:700}),{evaluate:js,waitFor}=browser
  try {
    await js(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length===1')
    await js(`document.querySelector('[aria-label=测试轮次]').value='6';__click('运行',document.querySelector('.bar'))`)
    for(let round=1;round<=6;round++) {
      await waitFor(`__calls.filter(call=>call.command==='run_specs').length===${round}`)
      await js(`__finishRun({passed:1,failed:0,cancelled:false,tests:[{spec:'cypress/e2e/home.cy.js',name:'首页 / case',status:'passed'}]})`)
    }
    await waitFor('!document.querySelector(".result-round-tabs [role=tab]").disabled')
    assert.equal(await js(`document.querySelector('.source-round-tabs [aria-label="上一轮"]').disabled`),true)
    for(let round=1;round<=6;round++) {
      await js(`document.querySelector('.source-round-tabs [aria-label="下一轮"]').click()`)
      assert.equal(await js('document.querySelector(".result-round-tabs [aria-selected=true]").dataset.round'),String(round))
      await waitFor(`(()=>{const tab=document.querySelector('.source-round-tabs [aria-selected=true]').getBoundingClientRect(),list=document.querySelector('.source-round-tabs .round-tab-list').getBoundingClientRect();return tab.left>=list.left-1&&tab.right<=list.right+1})()`)
    }
    assert.equal(await js(`document.querySelector('.source-round-tabs [aria-label="下一轮"]').disabled`),true)
    for(let round=5;round>=0;round--)await js(`document.querySelector('.result-round-tabs [aria-label="上一轮"]').click()`)
    assert.equal(await js('document.querySelector(".source-round-tabs [aria-selected=true]").dataset.round'),'current')
    await js(`document.querySelector('.source-round-tabs [aria-label="下一轮"]').click();document.querySelector('.source-round-tabs [aria-label="下一轮"]').click()`)
    for(const viewport of [{width:1000,height:700},{width:1440,height:980}]) {
      await browser.setViewport(viewport)
      await js(`document.querySelector('.panel > .artifacts-view').open=true;for(const file of document.querySelectorAll('.artifact-file'))if(file.querySelector('summary').textContent.endsWith('evidence.json'))file.open=true;document.querySelector('.round-iteration').open=true;document.querySelector('.round-source').open=true`)
      const layout=await js(`(()=>{const report=document.querySelector('.panel > .artifacts-view'),body=report.querySelector('.artifacts-body'),iteration=document.querySelector('.round-iteration-host'),log=document.querySelector('.log');return {
        bodyInside:body.getBoundingClientRect().bottom<=report.getBoundingClientRect().bottom,
        reportAboveIteration:report.getBoundingClientRect().bottom<=iteration.getBoundingClientRect().top,
        iterationAboveLog:iteration.getBoundingClientRect().bottom<=log.getBoundingClientRect().top,
        rails:[...document.querySelectorAll('.round-tab-list')].map(list=>getComputedStyle(list).overflowX),
        horizontalOverflow:document.documentElement.scrollWidth>innerWidth,
        panelHeight:document.querySelector('.panel').getBoundingClientRect().height,
      }})()`)
      assert.equal(layout.bodyInside,true,'expanded evidence must stay inside the report area')
      assert.equal(layout.reportAboveIteration,true,'report and iteration areas must not overlap')
      assert.equal(layout.iterationAboveLog,true,'iteration content must remain above the log')
      assert.deepEqual(layout.rails,['hidden','hidden'])
      assert.equal(layout.horizontalOverflow,false)
      assert.ok(layout.panelHeight>100)
      assert.equal(await js(`(()=>{const panel=document.querySelector('.panel');panel.scrollTop=panel.scrollHeight;return panel.scrollTop>0})()`),true,'long content remains accessible by scrolling the panel')
    }
    assert.deepEqual(browser.exceptions,[])
  }finally {await browser.close()}
})
