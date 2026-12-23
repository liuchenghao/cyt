import test from 'node:test'
import assert from 'node:assert/strict'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

test('settings impose no max on output tokens or request seconds and save values above the old caps',{timeout:30000},async()=>{
  const browser=await openBrowser(fixture),{evaluate:js,waitFor}=browser
  try {
    await js(`__click('设置',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".settings-form").textContent.includes("API Key 已保存")')
    const values=await js(`(()=>{const inputs=[...document.querySelectorAll('.settings-form input[type=number]')];return inputs.map(input=>({max:input.max,min:input.min,value:input.value}))})()`)
    assert.deepEqual(values.map(value=>value.max),['',''])
    assert.deepEqual(values.map(value=>value.value),['16384','300'])
    await js(`{const inputs=[...document.querySelectorAll('.settings-form input[type=number]')];inputs[0].value='1000000';inputs[1].value='3600';if(!document.querySelector('.settings-form').checkValidity())throw new Error('large values blocked by HTML validation');__click('保存设置')}`)
    await waitFor('__calls.some(call=>call.command==="ai_settings_save")')
    const saved=await js('__calls.find(call=>call.command==="ai_settings_save").args.settings')
    assert.equal(saved.maxOutputTokens,1000000)
    assert.equal(saved.requestTimeoutSeconds,3600)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})
