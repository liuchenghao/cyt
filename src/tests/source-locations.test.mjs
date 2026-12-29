import test from 'node:test'
import assert from 'node:assert/strict'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

const spec = 'cypress/e2e/home.cy.js'
const sources = [33, 55].map(line => Array.from({length:60}, (_, i) =>
  i + 1 === line ? '  expect(actual).to.eq(expected)' : '// source line ' + (i + 1)).join('\n'))
const recorded = fixture + `(() => {
  const fetch=window.fetch;
  window.fetch=async(url,options)=>{
    const response=await fetch(url,options);
    if(!String(url).startsWith('http://127.0.0.1:14721/call'))return response;
    const {command,args}=JSON.parse(options.body),body=await response.json();
    if(command==='run_specs') {
      const round=args.request.round;
      body.data.report={reportId:'lines-'+round,files:[{
        path:'evidence.json',mime:'application/json',content:JSON.stringify({evidence:{specs:[{
          path:${JSON.stringify(spec)},content:${JSON.stringify(sources)}[round-1]
        }]}})
      }]};
    }
    return new Response(JSON.stringify(body),{status:response.status});
  };
})();`

test('runtime assertion links open the matching round and highlight its recorded source line', {timeout:30000}, async()=>{
  const browser=await openBrowser(recorded,{width:1280,height:900})
  const {evaluate:js,waitFor}=browser
  try {
    await js(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length===1')
    await js(`document.querySelector('[aria-label=测试轮次]').value='2';__click('运行',document.querySelector('.bar'))`)
    for (const [i,line] of [33,55].entries()) {
      await waitFor(`__calls.filter(c=>c.command==='run_specs').length===${i+1}`)
      const error=`第 ${line} 行：第 1 条 expect：实际为 false，期望 eq expected（true）`
      await js(`__runEvent('failed');__finishRun({passed:0,failed:1,cancelled:false,tests:[{
        spec:${JSON.stringify(spec)},name:'首页 / case',status:'failed',error:${JSON.stringify(error)}
      }]})`)
    }
    await waitFor('!document.querySelector(".result-round-tabs [role=tab]").disabled')
    for (const [i,line] of [55,33].entries()) {
      const round=i===0?2:1
      await js(`document.querySelector('.result-round-tabs [data-round="${round}"]').click()`)
      await js(`document.querySelector('.banner .source-jump').click()`)
      assert.equal(await js('document.querySelector(".source-round-tabs [aria-selected=true]").dataset.round'),String(round))
      assert.equal(await js('document.querySelector(".round-source .source-error").dataset.line'),String(line))
      assert.equal(await js('document.activeElement.dataset.line'),String(line))
      assert.equal(await js('document.querySelector(".round-source .source-code").textContent'),sources[round-1])
      assert.equal(await js('document.querySelectorAll(".round-source .source-line").length'),60)
    }
    assert.deepEqual(browser.exceptions,[])
  } finally {await browser.close()}
})
