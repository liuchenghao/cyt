import test from 'node:test'
import assert from 'node:assert/strict'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'
import fs from 'node:fs'

const qaFixture=fixture+`(() => {
  const fetch=window.fetch;window.__qaSpecs=['cypress/e2e/home.cy.js'];window.__qaCounter=0;
  window.fetch=async(url,options)=>{
    if(!String(url).startsWith('http://127.0.0.1:14721/call'))return fetch(url,options);
    const {command,args}=JSON.parse(options.body),request=args.request || args;
    if(command==='ai_qa_explore') {
      __calls.push({command,args});window.__qaCounter++;
      window.__emit({event:'ai-event',payload:{id:request.id,type:'qa_observe',observationId:'observation-'+__qaCounter,probe:{kind:'element',selector:'#login'}}});
      const data=await new Promise(resolve=>{window.__finishQa=()=>resolve({analysisId:'analysis-'+__qaCounter,summary:'观察到登录按钮，补充入口可见性用例',status:'完成只读观察',
        records:[{id:'OBS-1',status:'OBSERVED',observationCommand:{kind:'element',selector:'#login'},observed:{tag:'button',text:'登录',visible:true},hypothesis:'入口是按钮',nextCommand:'验证可见性',evidenceRef:'observations.json#/observations/0'}],
        testPoints:[{id:'TP-1',title:'登录入口可见',expected:'登录按钮可见',evidenceIds:['OBS-1']}],files:[{path:'qa-analysis.md',mime:'text/markdown',content:'# AI 探索记录'}],directory:'/project/reports/qa-'+__qaCounter})});
      return new Response(JSON.stringify({ok:true,data}));
    }
    if(command==='ai_qa_observe') {__calls.push({command,args});return new Response(JSON.stringify({ok:true,data:{accepted:true}}))}
    if(command==='ai_qa_generate') {__calls.push({command,args});return new Response(JSON.stringify({ok:true,data:{proposalId:'new-'+__qaCounter,specPath:request.spec,summary:'新增可见性用例',original:'',updated:'it("入口可见",()=>{cy.visit("/");cy.get("#login").should("be.visible")})',pageScript:'',validation:{ok:true,tests:['入口可见']}}}))}
    const response=await fetch(url,options),body=await response.json();
    if(command==='open_project')body.data.specs=[...__qaSpecs];
    if(command==='run_specs')body.data.report={reportId:'report-'+request.round,directory:'/project/reports/'+request.round,files:[{path:'evidence.json',mime:'application/json',content:JSON.stringify({evidence:{specs:[{path:'cypress/e2e/home.cy.js',content:'it("首页 / case",()=>{cy.get("#login").should("contain","登录")})'}]}})}]};
    if(command==='ai_report_batch')body.data={reportId:'aggregate',files:[]};
    if(command==='ai_apply') {const generated=__calls.find(call=>call.command==='ai_qa_generate'&&('new-'+call.args.request.analysisId.split('-')[1])===request.proposalId);__qaSpecs.push(generated.args.request.spec);body.data={fileChanged:true};}
    return new Response(JSON.stringify(body),{status:response.status});
  };
})();`

test('each round waits for switched-on AI exploration, creates new cases and preserves history before starting the next round',{timeout:30000},async()=>{
  const browser=await openBrowser(qaFixture,{width:1280,height:950}),{evaluate:js,waitFor}=browser
  try {
    await js(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length===1')
    assert.equal(await js(`document.querySelector('[aria-label="每轮后 AI 探索与迭代"]').checked`),true)
    await js(`document.querySelector('[aria-label=测试轮次]').value='2';__click('运行',document.querySelector('.bar'))`)
    for(let round=1;round<=2;round++) {
      await waitFor(`__calls.filter(call=>call.command==='run_specs').length===${round}`)
      await js(`__runEvent('${round===1?'failed':'passed'}');__finishRun({passed:${round===1?0:1},failed:${round===1?1:0},cancelled:false,tests:[{spec:'cypress/e2e/home.cy.js',name:'首页 / case',status:'${round===1?'failed':'passed'}'}]})`)
      await waitFor(`__calls.filter(call=>call.command==='ai_qa_explore').length===${round}`)
      await waitFor(`__calls.filter(call=>call.command==='ai_qa_observe').length===${round}`)
      assert.equal(await js('__calls.filter(call=>call.command==="run_specs").length'),round,'next round must wait for the current AI review')
      assert.equal(await js('document.querySelector(".round-iteration").open'),true)
      await js('__finishQa()')
      await waitFor(`__calls.filter(call=>call.command==='ai_qa_generate').length===${round}`)
    }
    await waitFor('!document.querySelector(".result-round-tabs [role=tab]").disabled')
    assert.equal(await js('__calls.filter(call=>call.command==="ai_apply").length'),0)
    assert.equal(await js('__calls.filter(call=>call.command==="run_specs").length'),2)
    await js(`document.querySelector('.result-round-tabs [data-round="1"]').click()`)
    assert.equal(await js('document.querySelectorAll(".qa-record").length'),1)
    assert.equal(await js('document.querySelectorAll(".qa-new-case").length'),1)
    assert.equal(await js('document.querySelectorAll(".round-proposals .proposal").length'),1)
    assert.match(await js('document.querySelector(".qa-test-point").textContent'),/登录入口可见/)
    await js(`__click('应用用例修改',document.querySelector('.qa-new-case'))`)
    await waitFor('document.querySelector(".qa-new-case").textContent.includes("已保存")')
    assert.equal(await js('document.querySelector(".source-round-tabs [aria-selected=true]").dataset.round'),'1')
    assert.equal(await js('document.querySelectorAll(".spec input").length'),1,'historical scope remains unchanged')
    await js(`document.querySelector('.source-round-tabs [data-round="current"]').click()`)
    assert.equal(await js('document.querySelectorAll(".spec input").length'),2)
    assert.equal(await js('document.querySelectorAll(".spec input:checked").length'),2)
    assert.deepEqual(browser.exceptions,[])
  }finally {await browser.close()}
})

test('turning exploration off runs only requested test rounds without AI calls',{timeout:30000},async()=>{
  const browser=await openBrowser(qaFixture),{evaluate:js,waitFor}=browser
  try {
    await js(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length===1')
    await js(`document.querySelector('[aria-label="每轮后 AI 探索与迭代"]').click();document.querySelector('[aria-label=测试轮次]').value='2';__click('运行',document.querySelector('.bar'))`)
    for(let round=1;round<=2;round++) {
      await waitFor(`__calls.filter(call=>call.command==='run_specs').length===${round}`)
      await js(`__finishRun({passed:1,failed:0,cancelled:false,tests:[]})`)
    }
    await waitFor('!document.querySelector(".result-round-tabs [role=tab]").disabled')
    assert.equal(await js('__calls.some(call=>call.command.startsWith("ai_qa_"))'),false)
    assert.equal(await js('__calls.some(call=>call.command==="ai_adjust")'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally {await browser.close()}
})

test('manual case and step execution preserves rounds and exploration, and the next batch continues the round count',{timeout:30000},async()=>{
  const browser=await openBrowser(qaFixture),{evaluate:js,waitFor}=browser
  try {
    await js(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length===1')
    await js(`__click('运行',document.querySelector('.bar'))`)
    await waitFor('__calls.filter(call=>call.command==="run_specs").length===1')
    await js(`__runEvent('passed');__commandEvent('passed');__finishRun({passed:1,failed:0,cancelled:false,tests:[{spec:'cypress/e2e/home.cy.js',name:'首页 / case',status:'passed'}]})`)
    await waitFor('Boolean(window.__finishQa)')
    await js('__finishQa()')
    await waitFor('!document.querySelector(".result-round-tabs [role=tab]").disabled')
    await js(`document.querySelector('.result-round-tabs [data-round="1"]').click()`)
    const original=await js(`({log:document.querySelector('.group[data-round="1"]').innerHTML,exploration:document.querySelector('.round-qa').innerHTML,qaCalls:__calls.filter(call=>call.command.startsWith('ai_qa_')).length,batchCalls:__calls.filter(call=>call.command==='ai_report_batch').length})`)

    await js(`__click('运行',document.querySelector('.group[data-round="1"] .case'))`)
    await waitFor('__calls.filter(call=>call.command==="run_specs").length===2')
    const manual=await js('__calls.filter(call=>call.command==="run_specs")[1].args.request')
    assert.equal(manual.manual,true);assert.equal(manual.round,undefined);assert.equal(manual.untilCommand,0)
    assert.equal(await js('document.querySelector(".result-round-tabs [aria-selected=true]").dataset.round'),'current')
    assert.equal(await js('document.querySelector(".round-iteration-host").hidden'),true)
    assert.equal(await js(`document.querySelector('[aria-label="每轮后 AI 探索与迭代"]').checked`),true)
    await js(`__runEvent('running');__commandEvent('running');__commandEvent('failed');__runEvent('failed');__finishRun({passed:0,failed:1,cancelled:false,tests:[{spec:'cypress/e2e/home.cy.js',name:'首页 / case',status:'failed',error:'手动核验失败'}]})`)
    await waitFor('document.querySelector(".status").textContent==="有失败"')
    assert.equal(await js('document.querySelectorAll(".result-round-tabs [role=tab]").length'),2)
    assert.equal(await js('__calls.filter(call=>call.command.startsWith("ai_qa_")).length'),original.qaCalls)
    assert.equal(await js('__calls.filter(call=>call.command==="ai_report_batch").length'),original.batchCalls)
    assert.equal(await js(`document.querySelector('.group[data-round="1"]').innerHTML`),original.log)
    assert.equal(await js('document.querySelectorAll(".metric b")[1].textContent'),'1')
    await js(`document.querySelector('.result-round-tabs [data-round="1"]').click()`)
    assert.equal(await js('document.querySelector(".round-qa").innerHTML'),original.exploration)
    assert.equal(await js('document.querySelector(".metric b").textContent'),'1')
    assert.equal(await js('document.querySelectorAll(".metric b")[1].textContent'),'0')
    await js(`document.querySelector('.result-round-tabs [data-round="current"]').click()`)
    assert.equal(await js('document.querySelector(".status").textContent'),'有失败')
    assert.equal(await js('document.querySelector(".round-iteration-host").hidden'),true)

    await js(`document.querySelector('.result-round-tabs [data-round="1"]').click();__click('运行',document.querySelector('.group[data-round="1"] .cmd'))`)
    await waitFor('__calls.filter(call=>call.command==="run_specs").length===3')
    const step=await js('__calls.filter(call=>call.command==="run_specs")[2].args.request')
    assert.equal(step.manual,true);assert.equal(step.round,undefined);assert.equal(step.untilCommand,1)
    await js(`__runEvent('running');__commandEvent('running');__commandEvent('passed');__finishRun({passed:0,failed:0,cancelled:false,tests:[{spec:'cypress/e2e/home.cy.js',name:'首页 / case',status:'pinned'}]})`)
    await waitFor('document.querySelector(".status").textContent==="已停下"')
    assert.equal(await js(`document.querySelector('.group[data-round="1"]').innerHTML`),original.log)
    assert.equal(await js('__calls.filter(call=>call.command.startsWith("ai_qa_")).length'),original.qaCalls)
    await js(`document.querySelector('[aria-label="每轮后 AI 探索与迭代"]').click();__click('运行',document.querySelector('.bar'))`)
    await waitFor('__calls.filter(call=>call.command==="run_specs").length===4')
    const next=await js('__calls.filter(call=>call.command==="run_specs")[3].args.request')
    assert.equal(next.round,2);assert.equal(next.manual,undefined)
    await js(`__runEvent('passed');__finishRun({passed:1,failed:0,cancelled:false,tests:[{spec:'cypress/e2e/home.cy.js',name:'首页 / case',status:'passed'}]})`)
    await waitFor('!document.querySelector(".result-round-tabs [role=tab]").disabled')
    assert.equal(await js('document.querySelectorAll(".result-round-tabs [role=tab]").length'),3)
    assert.equal(await js('__calls.filter(call=>call.command.startsWith("ai_qa_")).length'),original.qaCalls)
    assert.deepEqual(browser.exceptions,[])
  }finally {await browser.close()}
})

test('one malformed new case does not discard exploration or prevent other cases and failed-case revisions',{timeout:30000},async()=>{
  const partialFixture=qaFixture+`(() => {const fetch=window.fetch;window.fetch=async(url,options)=>{
    if(!String(url).startsWith('http://127.0.0.1:14721/call'))return fetch(url,options);
    const {command,args}=JSON.parse(options.body),request=args.request || args;
    if(command==='ai_qa_generate'&&request.testPointId==='TP-1'&&!window.__allowFirstCase){
      __calls.push({command,args});return new Response(JSON.stringify({ok:false,error:'用例脚本 JavaScript 语法无效：'+request.spec+'；第 2 行，第 31 列'}),{status:400});
    }
    const response=await fetch(url,options),body=await response.json();
    if(command==='ai_qa_explore')body.data.testPoints.push({id:'TP-2',title:'第二条候选路径',expected:'入口文本可观察',evidenceIds:['OBS-1']});
    return new Response(JSON.stringify(body),{status:response.status});
  }} )();`
  const browser=await openBrowser(partialFixture,{width:1280,height:950}),{evaluate:js,waitFor}=browser
  try {
    await js(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length===1')
    await js(`__click('运行',document.querySelector('.bar'))`)
    await waitFor('__calls.some(call=>call.command==="run_specs")')
    await js(`__finishRun({passed:0,failed:1,cancelled:false,tests:[{spec:'cypress/e2e/home.cy.js',name:'首页 / case',status:'failed',error:'原断言待核验'}]})`)
    await waitFor('__calls.some(call=>call.command==="ai_qa_explore")')
    await js('__finishQa()')
    await waitFor('!document.querySelector(".result-round-tabs [role=tab]").disabled')
    assert.equal(await js('__calls.filter(call=>call.command==="ai_qa_generate").length'),2,'remaining points must still generate')
    assert.equal(await js('__calls.filter(call=>call.command==="ai_adjust").length'),1,'failed-case review must still run')
    assert.equal(await js('document.querySelectorAll(".qa-record").length'),1)
    assert.equal(await js('document.querySelectorAll(".qa-new-case .proposal").length'),1)
    assert.match(await js('document.querySelector(".qa-new-case-error").textContent'),/第 2 行/)
    assert.match(await js('document.querySelector(".round-qa > .form-notice").textContent'),/部分/)
    assert.equal(await js('document.querySelector(".panel > .banner")'),null)
    assert.equal(await js('Boolean(document.querySelector(".main > .runner-status-footer > .banner"))'),true)
    assert.doesNotMatch(await js('document.querySelector(".main").textContent'),/默认使用 Tauri 自带/)
    await js(`__allowFirstCase=true;__click('重试此用例',document.querySelector('.qa-new-case'))`)
    await waitFor('document.querySelectorAll(".qa-new-case .proposal").length===2')
    await waitFor('!document.querySelector(".result-round-tabs [role=tab]").disabled')
    assert.equal(await js('__calls.filter(call=>call.command==="ai_qa_explore").length'),1,'retry only regenerates the failed case')
    assert.equal(await js('__calls.filter(call=>call.command==="ai_adjust").length'),1)
    assert.equal(await js('document.querySelectorAll(".qa-new-case-error").length'),0)
    assert.match(await js('document.querySelector(".round-qa > .form-notice").textContent'),/已完成/)
    await js(`document.querySelector('.result-round-tabs [data-round="1"]').click()`)
    assert.match(await js('document.querySelector(".runner-status-footer .banner").textContent'),/第 1 轮/)
    assert.deepEqual(browser.exceptions,[])
  }finally {await browser.close()}
})

test('native QA browser script returns actual read-only element states and masks sensitive inputs',{timeout:30000},async()=>{
  const browser=await openBrowser(fixture),{evaluate:js}=browser
  const script=fs.readFileSync(new URL('../../src-tauri/src/qa-observe.js',import.meta.url),'utf8')
  try {
    await js(`const area=document.createElement('div');area.id='qa-probe-fixture';area.innerHTML='<button id="qa-login">登录</button><input type="password" value="private-password"><input value="private-input"><a href="https://example.test/?token=private-token">入口</a>';document.body.append(area);window.__clicked=0;document.querySelector('#qa-login').onclick=()=>window.__clicked++`)
    const element=await js(`new Function('probe',${JSON.stringify(script)})({kind:'element',selector:'#qa-login'})`)
    assert.equal(element.elements[0].tag,'button');assert.equal(element.elements[0].text,'登录');assert.equal(element.elements[0].visible,true)
    assert.equal(await js('__clicked'),0)
    const page=await js(`new Function('probe',${JSON.stringify(script)})({kind:'page'})`)
    assert.doesNotMatch(page.html,/private-password|private-input|private-token/)
    await js(`document.querySelector('#qa-probe-fixture').remove()`)
    assert.deepEqual(browser.exceptions,[])
  }finally {await browser.close()}
})

test('a recovered attempt stays in one round and only a final failure is selected for revision',{timeout:30000},async()=>{
  const browser=await openBrowser(qaFixture),{evaluate:js,waitFor}=browser
  try {
    await js(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length===1')
    await js(`__click('运行',document.querySelector('.bar'))`)
    await waitFor('!!window.__finishRun')
    await js(`(()=>{
      const spec='cypress/e2e/home.cy.js',test='首页 / case';
      __runEvent('running');__commandEvent('failed');
      __emit({id:'step-2',phase:'command',attempt:2,status:'passed',spec,test,command:'get ".old"'});
      __emit({id:'case-1',phase:'test',attempt:2,status:'passed',spec,test,detail:'第 2 次尝试通过（不稳定）'});
      __emit({id:'case-2',phase:'test',attempt:1,status:'failed',spec,test:'second',detail:'failed'});
      __finishRun({passed:1,failed:1,cancelled:false,tests:[{spec,name:test,status:'passed',flaky:true,attempts:[{attempt:1,status:'failed'},{attempt:2,status:'passed'}]},{spec,name:'second',status:'failed'}]});
    })()`)
    await waitFor('!!window.__finishQa');await js('__finishQa()')
    await waitFor('!document.querySelector(".result-round-tabs [role=tab]").disabled')
    assert.equal(await js('__calls.filter(c=>c.command==="ai_qa_explore").length'),1)
    assert.equal(await js('__calls.find(c=>c.command==="ai_adjust").args.request.test'),'second')
    assert.equal(await js('document.querySelectorAll(".result-round-tabs [role=tab]").length'),2)
    assert.match(await js('document.querySelector(".cmd[data-retry] .line").textContent'),/第 2 次/)
    assert.equal(await js('document.querySelectorAll(".cmd .run").length'),1)
    assert.deepEqual(await js('[...document.querySelectorAll(".metric b")].slice(0,2).map(n=>n.textContent)'),['1','1'])
    assert.deepEqual(browser.exceptions,[])
  }finally {await browser.close()}
})
