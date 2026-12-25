import test from 'node:test'
import assert from 'node:assert/strict'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

const names=['test-case-design','page-test-design','code-test-design','case-test-design','docs-test-design','manu-test-design','setup-test-qa','runner-api','auto-generation','auto-review']
const sources=['link','project','tests','requirements','manual']
const adapters=names.slice(1,6)
const multiSkillFixture=fixture.replace(
  "data = [{name: 'code-test-design', path: '/skills/SKILL.md', description: '生成测试'}]",
  `data = ${JSON.stringify(names.map(name=>({name,path:`/skills/${name}/SKILL.md`,description:name})))}`,
)

test('five independent multiselect sources compose Skills, and manual generation works without an opened project',{timeout:30000},async()=>{
  assert.notEqual(multiSkillFixture,fixture)
  const browser=await openBrowser(multiSkillFixture,{width:1280,height:900}),{evaluate:js,waitFor}=browser
  try {
    await js(`__click('生成',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".generation-skill").options.length===2')
    assert.deepEqual(await js(`[...document.querySelectorAll('.generation-source')].map(label=>({type:label.querySelector('input').type,value:label.querySelector('input').value,text:label.textContent}))`),
      sources.map((value,index)=>({type:'checkbox',value,text:['页面生成','代码生成','用例生成','文档生成','手动生成'][index]})))
    assert.equal(await js('document.querySelector(".generation-skill").selectedOptions[0].textContent'),'test-case-design')
    for(let mask=1;mask<32;mask++) {
      const selected=sources.filter((_,index)=>mask & 1<<index)
      const composition=await js(`(()=>{for(const input of document.querySelectorAll('.generation-source input')){const checked=${JSON.stringify(selected)}.includes(input.value);if(input.checked!==checked)input.click()}return document.querySelector('.generation-skill-composition').textContent})()`)
      assert.equal(composition,`组合：${['test-case-design',...selected.map(source=>adapters[sources.indexOf(source)]),'runner-api','auto-generation','auto-review'].join(' + ')}`)
    }
    await js(`{
      for(const input of document.querySelectorAll('.generation-source input'))if(input.checked!==(input.value==='manual'))input.click();
      document.querySelector('[aria-label=需求文档文字]').value='STALE-DOCUMENT';
      __submit(document.querySelector('.project-generator'));
    }`)
    await waitFor('document.querySelector("[data-generation-feedback]").textContent.includes("手动用例描述")')
    assert.equal(await js('__calls.some(call=>call.command==="ai_project_generate")'),false)
    await js(`document.querySelector('[aria-label=手动用例描述]').value='访问首页，标题可见。';__submit(document.querySelector('.project-generator'))`)
    await waitFor('!document.querySelector(".project-proposal").hidden')
    const request=await js('__calls.find(call=>call.command==="ai_project_generate").args.request')
    assert.deepEqual(request.sources,['manual'])
    assert.equal(request.manualText,'访问首页，标题可见。')
    assert.equal(request.requirementsText,'')
    assert.equal(request.pageContext,null)
    assert.equal(request.project,'')
    assert.equal(request.outputLayout,'case-per-file')
    assert.equal(await js('__calls.some(call=>["probe_page_url","open_project","run_specs","ai_project_save"].includes(call.command))'),false)
    assert.equal(await js('document.documentElement.scrollWidth>innerWidth'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})
