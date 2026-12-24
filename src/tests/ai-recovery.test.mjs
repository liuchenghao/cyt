import test from 'node:test'
import assert from 'node:assert/strict'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

const failed=fixture+`
window.__failNextAi=true;
const recoveryFetch=window.fetch;
window.fetch=async (url,options)=>{
  if(String(url).startsWith('http://127.0.0.1:14721/call')) {
    const {command,args}=JSON.parse(options.body);
    if(['ai_project_generate','ai_generate','ai_adjust'].includes(command)&&__failNextAi) {
      __failNextAi=false;__calls.push({command,args});
      __emit({event:'ai-event',payload:{id:args.request.id,type:'text_delta',text:'已读取标题证据，提案未完成'}});
      const error={id:args.request.id,type:'error',text:'AI 请求超时（300 秒；阶段：模型生成）',canContinue:true,resumeToken:'checkpoint-test'};
      setTimeout(()=>__emit({event:'ai-event',payload:error}),10);
      return new Response(JSON.stringify({ok:false,error:error.text}),{status:400});
    }
  }
  return recoveryFetch(url,options);
};`

async function openGenerator(browser,mode='grouped') {
  const {evaluate:js,waitFor}=browser
  if(mode!=='grouped') {
    await js(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length===1')
  }
  await js(`__click('生成',document.querySelector('.workspace-nav'))`)
  await waitFor('document.querySelector(".generation-skill").options.length===2')
  await js(`{const root=document.querySelector('.project-generator');root.querySelector('.generation-source input[value=requirements]').click();root.querySelector('[aria-label=需求文档文字]').value='标题应该存在';const mode=root.querySelector('select');mode.value=${JSON.stringify(mode)};mode.dispatchEvent(new Event('change',{bubbles:true}));}`)
}
const ready='[...document.querySelectorAll(".project-generator button")].some(n=>n.textContent==="继续生成"&&!n.hidden&&!n.disabled)'

test('batch timeout exposes manual retry/continue, handles late event metadata and continues without reprobe or autosave',{timeout:30000},async()=>{
  const browser=await openBrowser(failed,{width:640,height:480}),{evaluate:js,waitFor}=browser
  try {
    await openGenerator(browser)
    await js(`__submit(document.querySelector('.project-generator'))`)
    await waitFor(ready)
    assert.equal(await js('__calls.filter(c=>c.command==="ai_project_generate").length'),1,'no automatic retry')
    assert.equal(await js('document.querySelector(".project-proposal").hidden'),true)
    await js(`__holdAi=true;__click('继续生成',document.querySelector('.project-generator'))`)
    await waitFor('Boolean(window.__finishAi)')
    assert.equal(await js('[...document.querySelectorAll(".project-generator button")].find(n=>n.textContent==="继续生成").disabled'),true)
    await js(`__finishAi()`)
    await waitFor('!document.querySelector(".project-proposal").hidden')
    const calls=await js('__calls.filter(c=>c.command==="ai_project_generate").map(c=>c.args.request)')
    assert.equal(calls.length,2)
    assert.notEqual(calls[0].id,calls[1].id)
    assert.equal(calls[1].resumeToken,'checkpoint-test')
    assert.equal('requirementsText' in calls[1],false,'continuation uses the retained request, not a new prompt')
    assert.match(await js('document.querySelector(".project-generator [role=log]").textContent'),/已读取标题证据[\s\S]*继续原任务/)
    assert.equal(await js('__calls.some(c=>["probe_page_url","ai_project_save","ai_apply","run_specs"].includes(c.command))'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('edited input invalidates continuation while retry creates a fresh request using current input; reset removes recovery',{timeout:30000},async()=>{
  const browser=await openBrowser(failed),{evaluate:js,waitFor}=browser
  try {
    await openGenerator(browser)
    await js(`__submit(document.querySelector('.project-generator'))`)
    await waitFor(ready)
    await js(`const input=document.querySelector('[aria-label=需求文档文字]');input.value='新的标题规则';input.dispatchEvent(new Event('input',{bubbles:true}))`)
    assert.equal(await js('[...document.querySelectorAll(".project-generator button")].find(n=>n.textContent==="继续生成").disabled'),true)
    await js(`__emit({event:'ai-event',payload:{id:__calls.find(c=>c.command==='ai_project_generate').args.request.id,type:'error',canContinue:true,resumeToken:'late-old-token'}})`)
    assert.equal(await js('[...document.querySelectorAll(".project-generator button")].find(n=>n.textContent==="继续生成").disabled'),true,'late metadata cannot restore context after an input edit')
    await js(`__click('重试生成',document.querySelector('.project-generator'))`)
    await waitFor('!document.querySelector(".project-proposal").hidden')
    const request=await js('__calls.filter(c=>c.command==="ai_project_generate")[1].args.request')
    assert.equal(request.requirementsText,'新的标题规则')
    assert.equal('resumeToken' in request,false)
    await js(`__click('重置',document.querySelector('.project-generator').closest('.workspace-view'))`)
    assert.equal(await js('[...document.querySelectorAll(".project-generator button")].find(n=>n.textContent==="重试生成").hidden'),true)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('single-spec generation uses the same manual continuation flow and keeps approval separate',{timeout:30000},async()=>{
  const browser=await openBrowser(failed),{evaluate:js,waitFor}=browser
  try {
    await openGenerator(browser,'single')
    await js(`__submit(document.querySelector('.project-generator'))`)
    await waitFor(ready)
    await js(`__click('继续生成',document.querySelector('.project-generator'))`)
    await waitFor('!document.querySelector(".project-generator .proposal").hidden')
    const calls=await js('__calls.filter(c=>c.command==="ai_generate")')
    assert.equal(calls.length,2)
    assert.equal(calls[1].args.request.resumeToken,'checkpoint-test')
    assert.equal(await js('__calls.some(c=>["ai_apply","ai_page_apply","run_specs"].includes(c.command))'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('AI adjustment drawer distinguishes continue-generation from continue-running',{timeout:30000},async()=>{
  const browser=await openBrowser(failed),{evaluate:js,waitFor}=browser
  try {
    await js(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length===1')
    await js(`__runEvent('failed');__commandEvent('failed');__click('AI 调整',document.querySelector('.case'));document.querySelector('.ai-drawer [aria-label=用例说明]').value='修正标题';__submit(document.querySelector('.ai-drawer'))`)
    await waitFor('[...document.querySelectorAll(".ai-drawer button")].some(n=>n.textContent==="继续生成"&&!n.disabled&&!n.hidden)')
    await js(`__click('继续生成',document.querySelector('.ai-drawer'))`)
    await waitFor('!document.querySelector(".ai-drawer .proposal").hidden')
    const requests=await js('__calls.filter(c=>c.command==="ai_adjust").map(c=>c.args.request)')
    assert.equal(requests.length,2)
    assert.equal(requests[1].resumeToken,'checkpoint-test')
    assert.equal(await js('__calls.some(c=>["resume_run","ai_apply","ai_page_apply","run_specs"].includes(c.command))'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('settings expose and submit bounded AI request timeout',{timeout:30000},async()=>{
  const browser=await openBrowser(fixture),{evaluate:js,waitFor}=browser
  try {
    await js(`__click('设置',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".settings-form").textContent.includes("API Key 已保存")')
    assert.equal(await js(`document.querySelector('[aria-label="AI 请求超时（秒）"]').value`),'300')
    await js(`document.querySelector('[aria-label="AI 请求超时（秒）"]').value='420';__click('保存设置')`)
    await waitFor('__calls.some(c=>c.command==="ai_settings_save")')
    assert.equal(await js('__calls.find(c=>c.command==="ai_settings_save").args.settings.requestTimeoutSeconds'),420)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})
