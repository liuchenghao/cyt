import test from 'node:test'
import assert from 'node:assert/strict'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

async function adjuster(browser) {
  await browser.evaluate(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
  await browser.waitFor('document.querySelectorAll(".spec input").length===1')
  await browser.evaluate(`__runEvent('failed');__commandEvent('failed');__click('AI 调整',document.querySelector('.case'))`)
}

test('source and DOM pasted in adjustment instructions are omitted entirely from operation payloads',{timeout:20000},async()=>{
  const browser=await openBrowser(fixture);const {evaluate:js,waitFor}=browser
  try {
    await adjuster(browser)
    const code="describe('login',()=>{it('submit',()=>{cy.get('#password').type('sensitive-pass');cy.get('.submit').click()})})"
    await js(`document.querySelector('.ai-drawer [aria-label=用例说明]').value=${JSON.stringify(code)};__submit(document.querySelector('.ai-drawer'))`)
    await waitFor('__operations.some(item=>item.action==="ai_adjust"&&item.status==="completed")')
    assert.equal(await js('JSON.stringify(__operations).includes("sensitive-pass")'),false)
    assert.equal(await js('JSON.stringify(__operations).includes("#password")'),false)
    assert.match(await js('__operations.find(item=>item.action==="ai_adjust").instructionSummary'),/已省略/)
    await js(`document.querySelector('.ai-drawer [aria-label=用例说明]').value='<section>private-DOM-value</section>';__submit(document.querySelector('.ai-drawer'))`)
    await waitFor('__operations.filter(item=>item.action==="ai_adjust"&&item.status==="completed").length===2')
    assert.equal(await js('JSON.stringify(__operations).includes("private-DOM-value")'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('page-only adjustment requirements and credential-free URL context are logged without page evidence',{timeout:20000},async()=>{
  const browser=await openBrowser(fixture);const {evaluate:js,waitFor}=browser
  try {
    await adjuster(browser)
    await js(`document.querySelector('.ai-drawer [aria-label=页面说明]').value='页面导航应与标题对齐';document.querySelector('.ai-drawer [aria-label=调整页面]').value='https://example.test/settings?token=private-query';__submit(document.querySelector('.ai-drawer'))`)
    await waitFor('__operations.some(item=>item.action==="ai_adjust"&&item.status==="completed")')
    const result=await js('__operations.find(item=>item.action==="ai_adjust"&&item.status==="started")')
    assert.match(result.instructionSummary,/页面导航应与标题对齐/)
    assert.match(result.instructionSummary,/https:\/\/example.test\/settings/)
    assert.equal(result.instructionSummary.includes('private-query'),false)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('one never-settling audit times out, warns, and lets subsequent operation records progress',{timeout:20000},async()=>{
  const delayed=fixture+`let firstAudit=true;const delegateFetch=window.fetch;window.fetch=async(url,options)=>{if(firstAudit&&String(url).startsWith('http://127.0.0.1:14721/call')&&JSON.parse(options.body).command==='ai_operation_record'){firstAudit=false;return new Promise(()=>{})}return delegateFetch(url,options)};window.__auditWarning=false;window.addEventListener('operation-log-error',()=>window.__auditWarning=true);`
  const browser=await openBrowser(delayed);const {evaluate:js}=browser
  try {
    await js(`document.querySelector('[aria-label=项目目录]').value='/project';__click('打开')`)
    await browser.waitFor('document.querySelectorAll(".spec input").length===1')
    await js(`new Promise(resolve=>setTimeout(resolve,5500))`)
    await browser.waitFor('__operations.length>0')
    assert.equal(await js('__auditWarning'),true)
    assert.ok(await js('__operations.some(item=>item.action==="open_project"&&item.status==="completed")'))
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})
