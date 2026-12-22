import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'
import { parsePageSnapshot } from '../page-snapshot.js'

async function prepare(browser) {
  const {evaluate:js,waitFor} = browser
  await js(`document.querySelector('.shell').style.width = '1440px'; __click('生成',document.querySelector('.workspace-nav'))`)
  await waitFor('document.querySelector(".generation-skill").options.length === 2')
  await js(`document.querySelector('.generation-source input[value=link]').click(); document.querySelector('.project-generator input[type=url]').value = 'https://example.test/'`)
}

test('generation controls are inline and generation/stream/review sections collapse and reopen', {timeout:30000}, async () => {
  const browser = await openBrowser(fixture, {width:1440,height:900})
  const {evaluate:js,waitFor} = browser
  try {
    await prepare(browser)
    assert.equal(await js(`(() => {
      const url = document.querySelector('.generation-link-row input[type=url]').getBoundingClientRect();
      return [...document.querySelectorAll('.generation-link-row > button, .generation-link-row .certificate-policy')].every(node => Math.abs(node.getBoundingClientRect().bottom - url.bottom) <= 2);
    })()`), true)
    assert.equal(await js(`(() => {
      const select = document.querySelector('.generation-skill').getBoundingClientRect();
      const button = document.querySelector('.generation-skill-row > button').getBoundingClientRect();
      return Math.abs(select.bottom - button.bottom) <= 2;
    })()`), true)
    assert.equal(await js('document.querySelectorAll(".generation-instruction-heading button:not([hidden])").length'), 2)
    assert.equal(await js(`(() => {
      const label = document.querySelector('.generation-instruction-heading > label').getBoundingClientRect();
      return [...document.querySelectorAll('.generation-instruction-heading button:not([hidden])')].every(button => {
        const rect = button.getBoundingClientRect(); return Math.abs((rect.top + rect.bottom - label.top - label.bottom) / 2) <= 2;
      });
    })()`), true)
    await js(`__submit(document.querySelector('.project-generator'))`)
    await waitFor('!document.querySelector(".project-proposal").hidden')
    assert.equal(await js('document.querySelector(".generation-panel > summary").textContent'), '用例生成')
    assert.equal(await js('document.querySelector(".generation-panel").open'), false)
    assert.equal(await js('document.querySelector(".project-generator > .ai-stream").open'), false)
    assert.equal(await js('document.querySelector(".project-proposal").open'), true)
    await js(`document.querySelector('.project-proposal > summary').click()`)
    assert.equal(await js('document.querySelector(".project-proposal").open'), false)
    await js(`document.querySelector('.project-proposal > summary').click(); document.querySelector('.generation-panel > summary').click()`)
    assert.equal(await js('document.querySelector(".generation-panel").open'), true)
    assert.deepEqual(browser.exceptions, [])
  } finally {await browser.close()}
})

test('manual snapshot changes become the actual generation evidence and invalid JSON cannot replace the snapshot', {timeout:30000}, async () => {
  const browser = await openBrowser(fixture)
  const {evaluate:js,waitFor} = browser
  try {
    await prepare(browser)
    await js(`__click('探测链接页面', document.querySelector('.project-generator'))`)
    await waitFor('!document.querySelector(".project-generator form .source-editor").hidden')
    await js(`__click('编辑', document.querySelector('.project-generator form .source-editor')); document.querySelector('[aria-label="编辑查看页面探测结果"]').value = 'bad JSON'; __click('保存修改', document.querySelector('.project-generator form .source-editor'))`)
    await waitFor('document.querySelector(".source-editor-form .bad")?.textContent.includes("JSON")')
    assert.equal(await js('document.querySelector(".generation-instruction-heading button.primary").disabled'), true, 'unsaved evidence blocks generation')
    await js(`document.querySelector('[aria-label="编辑查看页面探测结果"]').value = JSON.stringify({url:'https://example.test/',title:'Edited page',html:'<h1>Edited evidence</h1>',links:[]}); __click('保存修改', document.querySelector('.project-generator form .source-editor'))`)
    await waitFor('!document.querySelector(".generation-instruction-heading button.primary").disabled')
    await js(`__submit(document.querySelector('.project-generator'))`)
    await waitFor('__calls.some(c => c.command === "ai_project_generate")')
    assert.equal(await js('__calls.find(c => c.command === "ai_project_generate").args.request.pageContext.html'), '<h1>Edited evidence</h1>')
    assert.equal(await js('__calls.find(c => c.command === "ai_project_generate").args.request.pageContext.edited'), true)
    assert.equal(await js('__calls.filter(c => c.command === "probe_page_url").length'), 1)
    assert.deepEqual(browser.exceptions, [])
  } finally {await browser.close()}
})

test('edited specs get a new validated proposal ID; invalid syntax blocks saving until corrected', {timeout:30000}, async () => {
  const browser = await openBrowser(fixture)
  const {evaluate:js,waitFor} = browser
  try {
    await prepare(browser)
    await js(`__submit(document.querySelector('.project-generator'))`)
    await waitFor('!document.querySelector(".project-proposal").hidden')
    await js(`__click('编辑', document.querySelector('.project-files .source-editor')); document.querySelector('.project-files textarea').value = "it('bad', () => cy.unsupported())"; __click('保存修改', document.querySelector('.project-files .source-editor'))`)
    await waitFor('__calls.filter(c => c.command === "ai_project_update").length === 1')
    await waitFor('document.querySelector(".project-proposal .bad")?.textContent.includes("不支持")')
    assert.equal(await js('[...document.querySelectorAll(".project-proposal button")].find(b => b.textContent === "保存为独立项目").disabled'), true)
    await js(`__click('编辑', document.querySelector('.project-files .source-editor')); document.querySelector('.project-files textarea').value = "it('edited', () => cy.get('h1').should('exist'))"; __click('保存修改', document.querySelector('.project-files .source-editor'))`)
    await waitFor('__calls.filter(c => c.command === "ai_project_update").length === 2')
    await waitFor('![...document.querySelectorAll(".project-proposal button")].find(b => b.textContent === "保存为独立项目").disabled')
    await js(`__click('保存为独立项目', document.querySelector('.project-proposal'))`)
    await waitFor('__calls.some(c => c.command === "ai_project_save")')
    assert.equal(await js('__calls.find(c => c.command === "ai_project_save").args.request.projectId'), 'batch-edit-2')
    assert.equal(await js('window.__projectProposal.files[0].content'), "it('edited', () => cy.get('h1').should('exist'))")
    assert.deepEqual(browser.exceptions, [])
  } finally {await browser.close()}
})

test('snapshot validation rejects unsafe URLs, malformed fields and excessive content', () => {
  const value = {url:'https://example.test/',title:'Page',html:'<h1>Page</h1>',links:[]}
  assert.equal(parsePageSnapshot(JSON.stringify(value)).edited, true)
  for (const update of [{url:'javascript:alert(1)'},{url:'https://user:secret@example.test/'},{html:''},{html:'x'.repeat(60001)},{links:[{text:'bad'}]}]) {
    assert.throws(() => parsePageSnapshot(JSON.stringify({...value,...update})))
  }
})
