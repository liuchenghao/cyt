import test from 'node:test'
import assert from 'node:assert/strict'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

test('generation defaults to classified case scripts, retains legacy modes and uses automation-case wording',{timeout:30000},async()=>{
  const browser=await openBrowser(fixture),{evaluate:js,waitFor}=browser
  try {
    await js(`__click('生成',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".generation-skill").options.length===2')
    const mode=await js(`(()=>{const select=document.querySelector('.project-generator form select');return {value:select.value,options:[...select.options].map(option=>({value:option.value,text:option.textContent}))}})()`)
    assert.equal(mode.value,'grouped')
    assert.match(mode.options[0].text,/默认.*每个用例一个脚本.*每类用例一个目录/)
    assert.deepEqual(mode.options.map(option=>option.value),['grouped','batch','single','update'])
    const view=await js('document.querySelector(".project-generator").closest(".workspace-view").textContent')
    assert.match(view,/自动化用例|自动化测试用例/)
    assert.doesNotMatch(view,/自动化规格|自动化测试规格/)
    await js(`{const root=document.querySelector('.project-generator');root.querySelector('.generation-source input[value=requirements]').click();root.querySelector('[aria-label=需求文档文字]').value='登录和注册';__submit(root)}`)
    await waitFor('!document.querySelector(".project-proposal").hidden')
    assert.equal(await js('__calls.find(call=>call.command==="ai_project_generate").args.request.outputLayout'),'case-per-file')
    assert.match(await js('document.querySelector(".project-output-layout").textContent'),/每个用例一个脚本.*每类用例一个目录/)
    assert.equal(await js('document.querySelector(".project-files .source-editor").dataset.path'),'cypress/e2e/home/home-title.cy.js')
    assert.equal(await js('__calls.some(call=>call.command==="open_project"||call.command==="ai_project_save")'),false)
    await js(`__click('重置',document.querySelector('.generation-heading'))`)
    assert.equal(await js('document.querySelector(".project-generator form select").value'),'grouped')
    await js(`{const root=document.querySelector('.project-generator'),mode=root.querySelector('select');mode.value='batch';mode.dispatchEvent(new Event('change',{bubbles:true}));root.querySelector('.generation-source input[value=requirements]').click();root.querySelector('[aria-label=需求文档文字]').value='首页';__submit(root)}`)
    await waitFor('__calls.filter(call=>call.command==="ai_project_generate").length===2&&!document.querySelector(".project-proposal").hidden')
    assert.equal(await js('__calls.filter(call=>call.command==="ai_project_generate")[1].args.request.outputLayout'),'batch')
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})
