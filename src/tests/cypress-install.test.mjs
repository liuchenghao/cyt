import test from 'node:test'
import assert from 'node:assert/strict'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

test('missing Cypress shows install action before creating a round; installation finishes without executing specs',{timeout:30000},async()=>{
  const source=fixture.replace("else if (command === 'ai_cypress_status') data={ready:true,version:'16.3.0'};",`else if(command==='ai_cypress_status')data={ready:Boolean(window.__cypressReady),message:'Cypress npm 包未安装，使用软件自带 Node 安装。'};
    else if(command==='ai_cypress_install')data=await new Promise(resolve=>{window.__finishInstall=()=>{window.__cypressReady=true;resolve({ready:true,version:'16.3.0'})}});`)+`
    window.__TAURI_INTERNALS__={transformCallback:()=>1,async invoke(command,args){
      if(command==='plugin:event|listen')return 1;
      if(command==='app_info')return {browsers:[{label:'WebView',path:'webview://tauri'},{label:'Chrome',path:'/chrome'}]};
      if(command==='example_path')return '/project';
      if(['feedback_command','ai_config_package_command'].includes(command)){command=args.command;args=args.request;}
      const response=await fetch('http://127.0.0.1:14721/call',{body:JSON.stringify({command,args:args || {}})});
      const result=await response.json();if(!result.ok)throw new Error(result.error);return result.data;
    }};`
  assert.notEqual(source,fixture)
  const browser=await openBrowser(source)
  const {evaluate:js,waitFor}=browser
  try {
    await js(`__click('示例')`)
    await waitFor('document.querySelectorAll(".spec input").length===1')
    await js(`{const engine=document.querySelector('select[aria-label="运行器"]');engine.value='cypress';engine.dispatchEvent(new Event('change'))}`)
    await js(`if(!document.querySelector('.spec input').checked)__click('全选'); __click('运行',document.querySelector('.bar'))`)
    await waitFor(`!document.querySelector('[aria-label="使用软件自带 Node 安装 Cypress"]').hidden`)
    assert.equal(await js('__calls.some(call=>call.command==="run_specs")'),false)
    assert.equal(await js(`document.querySelectorAll('.round-tab-list [data-round="1"]').length`),0)
    await js(`__click('安装 Cypress')`)
    await waitFor('Boolean(window.__finishInstall)')
    assert.equal(await js(`document.querySelector('[aria-label="使用软件自带 Node 安装 Cypress"]').disabled`),true)
    await js('__finishInstall()')
    await waitFor('document.body.textContent.includes("安装并验证完成")')
    assert.equal(await js('__calls.some(call=>call.command==="run_specs")'),false)
    await js(`if(document.querySelector('.auto-qa input').checked)document.querySelector('.auto-qa input').click();__click('运行',document.querySelector('.bar'))`)
    await waitFor('Boolean(window.__finishRun)')
    assert.equal(await js('__calls.find(call=>call.command==="run_specs").args.request.engine'),'cypress')
    await js('__finishRun({passed:1,failed:0,cancelled:false,tests:[]})')
    await waitFor('!document.querySelector(".runner-engine").disabled')
    assert.deepEqual(browser.exceptions,[])
  } finally {await browser.close()}
})
