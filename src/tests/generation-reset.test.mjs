import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

const reset = `document.querySelector('[aria-label="重置生成 / 更新测试用例"]')`
const deferredFixture = fixture + `
  const generationFetch = window.fetch;
  window.fetch = async (url, options) => {
    const response = await generationFetch(url, options);
    if (String(url).startsWith('http://127.0.0.1:14721/call') && JSON.parse(options.body).command === window.__holdCommand) {
      return new Promise(resolve => { window.__finishCommand = () => resolve(response); });
    }
    return response;
  };
`

async function prepare(browser, skillCount = 2) {
  const { evaluate: js, waitFor } = browser
  await js(`document.querySelector('[aria-label=项目目录]').value='/project'; __click('打开')`)
  await waitFor('document.querySelectorAll(".spec input").length===1')
  await js(`__runEvent('failed'); __commandEvent('failed'); __click('生成',document.querySelector('.workspace-nav'))`)
  await waitFor(`document.querySelector('.generation-skill').options.length===${skillCount}`)
}

async function blockedReset(browser) {
  assert.equal(await browser.evaluate(`${reset}.disabled`), true)
  await browser.evaluate(`${reset}.dispatchEvent(new MouseEvent('click',{bubbles:true}))`)
}

async function releaseCommand(browser) {
  await browser.evaluate(`__holdCommand=''; __finishCommand(); __finishCommand=null`)
  await browser.waitFor(`!${reset}.disabled`)
}

test('generation reset clears inputs and saved previews while preserving project, Skill, TLS policy and directory', {timeout:30000}, async () => {
  const multipleSkills = fixture.replace(
    "data = [{name: 'code-test-design', path: '/skills/SKILL.md', description: '生成测试'}]",
    "data = [{name:'code-test-design',path:'/skills/SKILL.md',description:'生成测试'},{name:'other',path:'/other/SKILL.md',description:'其他 Skill'}]",
  )
  assert.notEqual(multipleSkills, fixture)
  const browser = await openBrowser(multipleSkills, {width:1440,height:900})
  const { evaluate: js, waitFor } = browser
  try {
    await prepare(browser, 3)
    await js(`{
      const skill=document.querySelector('.generation-skill');skill.value='/other/SKILL.md';skill.dispatchEvent(new Event('change'));
      for(const input of document.querySelectorAll('.generation-source input'))input.click();
      document.querySelector('.generation-test-sources input').checked=true;
      document.querySelector('.generation-link-row [role=switch]').click();
      document.querySelector('.project-generator input[type=url]').value='https://example.test/';
      document.querySelector('[aria-label="生成 / 更新要求（可选）"]').value='覆盖标题';document.querySelector('[aria-label=手动用例描述]').value='标题可见';
      const transfer=new DataTransfer();transfer.items.add(new File(['需求正文'],'requirements.md',{type:'text/markdown'}));
      const file=document.querySelector('.project-generator input[type=file]');file.files=transfer.files;file.dispatchEvent(new Event('change'));
    }`)
    await waitFor('document.querySelector("[aria-label=需求文档文字]").value==="需求正文"')
    await js(`__click('探测链接页面',document.querySelector('.project-generator'))`)
    await waitFor('!document.querySelector(".project-generator form .source-editor").hidden')
    await js(`__click('编辑',document.querySelector('.project-generator form .source-editor'));document.querySelector('.project-generator form .source-editor textarea').value=JSON.stringify({url:'https://example.test/',title:'Manual',html:'<h1>Manual</h1>',links:[]});__click('保存修改',document.querySelector('.project-generator form .source-editor'))`)
    await waitFor(`!${reset}.disabled`)
    await js(`__submit(document.querySelector('.project-generator'))`)
    await waitFor('!document.querySelector(".project-proposal").hidden')
    await waitFor('document.querySelectorAll(".project-proposal input")[1].value==="/generated"')
    await js(`document.querySelectorAll('.project-proposal input')[1].value='/keep-directory';__click('保存为独立项目',document.querySelector('.project-proposal'))`)
    await waitFor('document.querySelector(".project-proposal").textContent.includes("已保存：")')
    await js(`{
      const mode=document.querySelector('.project-generator form select');mode.value='update';mode.dispatchEvent(new Event('change'));
      const target=document.querySelectorAll('.project-generator form select')[2];target.selectedIndex=1;
      document.querySelector('input[placeholder="cypress/e2e/generated/generated-case.cy.js"]').value='cypress/e2e/custom.cy.js';
    }`)
    const source = await js('JSON.stringify(__projectProposal)')
    const calls = await js('__calls.filter(c=>c.command!=="ai_operation_record").length')
    assert.equal(await js(`${reset}.getBoundingClientRect().height`), 21)
    assert.equal(await js(`${reset}.getBoundingClientRect().left>document.querySelector('.generation-heading h1').getBoundingClientRect().right`), true)
    await js(`__click('重置',document.querySelector('.generation-heading'))`)
    assert.equal(await js('document.querySelectorAll(".generation-source input:checked,.generation-test-sources input:checked").length'), 0)
    assert.equal(await js('document.querySelector(".project-generator form select").value'), 'grouped')
    assert.deepEqual(await js(`[...document.querySelectorAll('.project-generator input[type=url],.project-generator input[type=file],.project-generator form textarea')].map(input=>input.value)`), ['', '', '', '', '', ''])
    assert.equal(await js(`document.querySelector('input[placeholder="cypress/e2e/generated/generated-case.cy.js"]').value`), 'cypress/e2e/generated/generated-case.cy.js')
    assert.equal(await js('document.querySelector(".project-generator form .source-editor pre").textContent'), '')
    assert.equal(await js('document.querySelector(".project-generator > .ai-stream pre").textContent'), '')
    assert.equal(await js('document.querySelector("[data-generation-feedback]").textContent'), '')
    assert.equal(await js('document.querySelector(".project-proposal").hidden'), true)
    assert.equal(await js('document.querySelector(".project-files").childElementCount'), 0)
    assert.equal(await js('document.querySelector(".generation-panel").open && document.querySelector(".project-generator > .ai-stream").open'), true)
    assert.equal(await js('document.querySelector(".generation-skill").value'), '/other/SKILL.md')
    assert.equal(await js('document.querySelectorAll(".project-proposal input")[1].value'), '/keep-directory')
    assert.equal(await js('document.querySelector(".generation-link-row [role=switch]").checked'), true)
    assert.equal(await js('document.querySelector(".bar [role=switch]").checked'), true)
    assert.equal(await js('document.querySelector("[aria-label=项目目录]").value'), '/project')
    assert.equal(await js('document.querySelector(".spec input").checked'), true)
    assert.equal(await js('document.querySelectorAll(".case").length'), 1)
    assert.equal(await js('document.querySelectorAll(".metric b")[1].textContent'), '1')
    assert.equal(await js('__calls.filter(c=>c.command!=="ai_operation_record").length'), calls, 'reset only adds an operation log, never calls a model, save/delete files, or stops a browser')
    assert.equal(await js('JSON.stringify(__projectProposal)'), source)
    await js(`__emit({event:'ai-event',payload:{id:__calls.find(c=>c.command==='ai_project_generate').args.request.id,type:'text_delta',text:'stale output'}})`)
    assert.equal(await js('document.querySelector(".project-generator > .ai-stream pre").textContent'), '')
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})

test('reset is blocked during probe, file import, AI generation, editing and project saving', {timeout:30000}, async () => {
  const browser = await openBrowser(deferredFixture)
  const { evaluate: js, waitFor } = browser
  try {
    await prepare(browser)
    await js(`document.querySelector('.generation-source input[value=link]').click();document.querySelector('.project-generator input[type=url]').value='https://example.test/';__holdCommand='probe_page_url';__click('探测链接页面',document.querySelector('.project-generator'))`)
    await waitFor('Boolean(window.__finishCommand)')
    await blockedReset(browser)
    assert.equal(await js('document.querySelector(".project-generator input[type=url]").value'), 'https://example.test/')
    await releaseCommand(browser)
    await js(`{
      document.querySelector('.generation-source input[value=requirements]').click();
      File.prototype.text=function(){return new Promise(resolve=>{__finishFile=()=>resolve('导入中的需求')})};
      const transfer=new DataTransfer();transfer.items.add(new File(['requirements'],'requirements.md'));
      const file=document.querySelector('.project-generator input[type=file]');file.files=transfer.files;file.dispatchEvent(new Event('change'));
    }`)
    await waitFor('Boolean(window.__finishFile)')
    await blockedReset(browser)
    await js('__finishFile()')
    await waitFor(`!${reset}.disabled`)
    assert.equal(await js('document.querySelector("[aria-label=需求文档文字]").value'), '导入中的需求')
    await js(`__holdAi=true;__submit(document.querySelector('.project-generator'))`)
    await waitFor('Boolean(window.__finishAi)')
    await blockedReset(browser)
    await js('__holdAi=false;__finishAi()')
    await waitFor(`!${reset}.disabled`)
    await js(`__click('编辑',document.querySelector('.project-files .source-editor'))`)
    await blockedReset(browser)
    await js(`__click('取消编辑',document.querySelector('.project-files .source-editor'))`)
    await waitFor(`!${reset}.disabled`)
    await js(`__holdCommand='ai_project_save';__click('保存为独立项目',document.querySelector('.project-proposal'))`)
    await waitFor('Boolean(window.__finishCommand)')
    await blockedReset(browser)
    assert.equal(await js('document.querySelector(".project-proposal").hidden'), false)
    await releaseCommand(browser)
    await js(`__click('重置',document.querySelector('.generation-heading'))`)
    assert.equal(await js('document.querySelector("[aria-label=需求文档文字]").value'), '')
    assert.equal(await js('document.querySelector(".project-proposal").hidden'), true)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})

test('single/update proposals reset safely without interrupting apply or discarding an existing memory overlay', {timeout:30000}, async () => {
  const browser = await openBrowser(deferredFixture)
  const { evaluate: js, waitFor } = browser
  const proposal = '[...document.querySelectorAll(".project-generator > .proposal")].find(node=>!node.hidden)'
  try {
    await prepare(browser)
    for (const mode of ['single', 'update']) {
      await js(`{
        const mode=document.querySelector('.project-generator form select');mode.value='${mode}';mode.dispatchEvent(new Event('change'));
        if(mode.value==='single')document.querySelector('.generation-source input[value=project]').click();
        else {document.querySelector('.generation-test-sources input').checked=true;const target=document.querySelectorAll('.project-generator form select')[2];target.selectedIndex=1;target.dispatchEvent(new Event('change'));}
        __submit(document.querySelector('.project-generator'));
      }`)
      await waitFor(`Boolean(${proposal})`)
      if (mode === 'single') {
        await js(`__holdCommand='ai_apply';__click('应用用例修改',${proposal})`)
        await waitFor('Boolean(window.__finishCommand)')
        await blockedReset(browser)
        assert.equal(await js(`Boolean(${proposal})`), true)
        await releaseCommand(browser)
      } else {
        await js(`__click('叠加调整（不改源文件）',${proposal})`)
        await waitFor(`${proposal}.textContent.includes('源规格文件未修改')`)
      }
      await js(`__click('重置',document.querySelector('.generation-heading'))`)
      assert.equal(await js('document.querySelectorAll(".project-generator > .proposal:not([hidden])").length'), 0)
      assert.deepEqual(await js('[...document.querySelectorAll(".project-generator > .proposal .source-code")].map(node=>node.textContent)'), ['', '', '', '', '', ''])
    }
    await js(`__click('运行',document.querySelector('.workspace-nav'));__click('运行',document.querySelector('.bar'))`)
    await waitFor('Boolean(window.__finishRun)')
    assert.equal(await js('__calls.find(c=>c.command==="run_specs").args.request.overrides["cypress/e2e/home.cy.js"]'), await js('__proposal.updated'))
    await js('__finishRun({passed:1,failed:0,cancelled:false,tests:[]})')
    await waitFor('document.querySelector(".status").textContent==="已通过"')
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})

test('generation reset cannot change inputs during a test run or href navigation', {timeout:30000}, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await prepare(browser)
    await js(`document.querySelector('.generation-source input[value=link]').click();document.querySelector('.project-generator input[type=url]').value='https://keep.test/';__click('运行',document.querySelector('.workspace-nav'));__click('运行',document.querySelector('.bar'))`)
    await waitFor('Boolean(window.__finishRun)')
    await js(`__click('生成',document.querySelector('.workspace-nav'))`)
    await blockedReset(browser)
    assert.equal(await js('document.querySelector(".project-generator input[type=url]").value'), 'https://keep.test/')
    await js('__finishRun({passed:1,failed:0,cancelled:false,tests:[]})')
    await waitFor(`!${reset}.disabled`)
    await js(`__click('运行',document.querySelector('.workspace-nav'));__runEvent('passed');__commandEvent('passed','href-step','should "have.attr", "href", "/next"');__holdNavigation=true;document.querySelector('.case[data-spec="cypress/e2e/home.cy.js"] .case-target').click()`)
    await waitFor('Boolean(window.__finishNavigation)')
    await js(`__click('生成',document.querySelector('.workspace-nav'))`)
    await blockedReset(browser)
    assert.equal(await js('document.querySelector(".project-generator input[type=url]").value'), 'https://keep.test/')
    await js('__finishNavigation()')
    await waitFor(`!${reset}.disabled`)
    await js(`__click('重置',document.querySelector('.generation-heading'))`)
    assert.equal(await js('document.querySelector(".project-generator input[type=url]").value'), '')
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
