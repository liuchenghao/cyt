import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

const deliveryFixture=fixture+`(() => {
  const previous=window.fetch;
  const artifacts=[{path:'docs/测试用例.md',mime:'text/markdown',encoding:'utf8',content:'# 测试用例文档\\n尚未执行'},
    {path:'docs/项目流程.md',mime:'text/markdown',encoding:'utf8',content:'# 项目流程'},
    {path:'docs/项目流程.png',mime:'image/png',encoding:'base64',content:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH8sAAAAASUVORK5CYII='},
    {path:'docs/业务流程与测试点.xmind',mime:'application/x-xmind',encoding:'base64',content:'UEs='}];
  window.fetch=async (url,options)=>{
    const response=await previous(url,options);
    if(!String(url).startsWith('http://127.0.0.1:14721/call'))return response;
    const {command,args}=JSON.parse(options.body);const body=await response.json();
    if(body.ok && ['ai_project_generate','ai_project_update','ai_project_prepare'].includes(command))body.data={...window.__projectProposal,...body.data,artifacts};
    if(body.ok && command==='generate_project_documents')body.data={directory:'/project/docs/generated-1',artifacts:[...artifacts,{...artifacts[2],path:'docs/项目流程-02.png'}]};
    if(body.ok && command==='run_specs') {
      if(window.__reportFailure)body.data.reportError='报告目录不可写';
      else body.data.report={reportId:'report-'+args.request.runId,directory:'/project/reports/'+args.request.runId,files:[
        {path:'report.md',mime:'text/markdown',content:'# 测试报告'}, {path:'report.html',mime:'text/html',content:'<h1>测试报告</h1>'}]};
    }
    if(body.ok && command==='ai_report_batch')body.data={reportId:'batch',directory:'/project/reports/batch',files:[
      {path:'report.md',mime:'text/markdown',content:'# 累计测试报告'}, {path:'report.html',mime:'text/html',content:'<h1>累计测试报告</h1>'}]};
    return new Response(JSON.stringify(body),{status:response.status,headers:{'content-type':'application/json'}});
  };
})();`

async function prepare(browser){
  await browser.evaluate(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
  await browser.waitFor('document.querySelectorAll(".spec input").length===1')
}

test('generated case docs, PNG/Markdown flow and XMind are visibly included with the batch', {timeout:30000},async()=>{
  const browser=await openBrowser(deliveryFixture,{width:1440,height:1000});const {evaluate:js,waitFor}=browser
  try{
    await js(`__click('生成',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".generation-skill").options.length===2')
    await js(`document.querySelector('.generation-source input[value=link]').click();document.querySelector('input[type=url]').value='https://example.test/';__submit(document.querySelector('.project-generator'))`)
    await waitFor('!document.querySelector(".project-proposal").hidden')
    assert.equal(await js('document.querySelector(".project-proposal .artifacts-view").hidden'),false)
    assert.equal(await js('document.querySelectorAll(".project-proposal .artifact-file").length'),4)
    assert.ok((await js('document.querySelector(".artifact-image").src')).startsWith('data:image/png;base64,'))
    assert.match(await js('document.querySelector(".project-proposal .artifacts-view").textContent'),/业务流程与测试点\.xmind/)
    await js(`__click('保存为独立项目',document.querySelector('.project-proposal'))`)
    await waitFor('document.querySelector(".project-proposal").textContent.includes("含用例文档")')
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('multiple rounds request a trusted batch report and display safe Markdown/HTML previews', {timeout:30000},async()=>{
  const browser=await openBrowser(deliveryFixture);const {evaluate:js,waitFor}=browser
  try{
    await prepare(browser)
    await js(`document.querySelector('[aria-label=测试轮次]').value='2';__click('运行',document.querySelector('.bar'))`)
    for(let round=1;round<=2;round++){
      await waitFor(`__calls.filter(c=>c.command==='run_specs').length===${round}`)
      assert.equal(await js('__calls.some(c=>c.command==="ai_report_batch")'),false,'post-round review must wait for requested rounds')
      await js(`__runEvent('passed');__finishRun({passed:1,failed:0,cancelled:false,tests:[]})`)
    }
    await waitFor('__calls.some(c=>c.command==="ai_report_batch")')
    await waitFor('document.querySelector(".status").textContent==="已通过"')
    assert.equal(await js('__calls.find(c=>c.command==="ai_report_batch").args.request.reportIds.length'),2)
    assert.equal(await js('"summary" in __calls.find(c=>c.command==="ai_report_batch").args.request'),false)
    assert.equal(await js('document.querySelector(".panel .artifacts-view").hidden'),false)
    assert.equal(await js('document.querySelector(".artifact-html").getAttribute("sandbox")'),'')
    assert.match(await js('document.querySelector(".panel .artifacts-view").textContent'),/累计测试报告/)
    await js(`__click('生成项目文档',document.querySelector('.bar'))`)
    await waitFor('__calls.some(c=>c.command==="generate_project_documents")')
    await waitFor('document.querySelector(".banner").textContent.includes("项目文档已保存")')
    assert.equal(await js('document.querySelectorAll(".panel .artifact-image").length'),2)
    assert.equal(await js('document.querySelectorAll(".panel .artifact-image[src]").length'),1)
    await js(`document.querySelectorAll('.panel .artifact-image')[1].parentElement.querySelector('summary').click()`)
    await waitFor(`document.querySelectorAll('.panel .artifact-image')[1].naturalWidth===1`)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('a missing round export never renumbers a later report as a full batch', {timeout:30000},async()=>{
  const browser=await openBrowser(deliveryFixture);const {evaluate:js,waitFor}=browser
  try{
    await prepare(browser)
    await js(`__reportFailure=true;document.querySelector('[aria-label=测试轮次]').value='2';__click('运行',document.querySelector('.bar'))`)
    await waitFor('Boolean(window.__finishRun)')
    await js(`__finishRun({passed:1,failed:0,cancelled:false,tests:[]})`)
    await waitFor('__calls.filter(c=>c.command==="run_specs").length===2')
    await js(`__reportFailure=false;__finishRun({passed:1,failed:0,cancelled:false,tests:[]})`)
    await waitFor('document.querySelector(".status").textContent==="已通过"')
    assert.equal(await js('__calls.find(c=>c.command==="ai_report_batch").args.request.reportIds.length'),1)
    assert.match(await js('document.querySelector(".panel .artifacts-view").textContent'),/第 1 轮.*报告目录不可写/)
    assert.equal(await js('__calls.filter(c=>c.command==="run_specs")[1].args.request.round'),2)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('report export failures remain visible but never rewrite the real test result', {timeout:30000},async()=>{
  const browser=await openBrowser(deliveryFixture);const {evaluate:js,waitFor}=browser
  try{
    await prepare(browser)
    await js(`__reportFailure=true;__click('运行',document.querySelector('.bar'))`)
    await waitFor('Boolean(window.__finishRun)')
    await js(`__runEvent('passed');__finishRun({passed:1,failed:0,cancelled:false,tests:[]})`)
    await waitFor('document.querySelector(".status").textContent==="已通过"')
    assert.equal(await js('document.querySelector(".metric b").textContent'),'1')
    assert.equal(await js('document.querySelectorAll(".metric b")[1].textContent'),'0')
    assert.match(await js('document.querySelector(".panel .artifacts-view").textContent'),/报告目录不可写/)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})
