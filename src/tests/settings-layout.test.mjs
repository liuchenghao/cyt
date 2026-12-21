import test from 'node:test'
import assert from 'node:assert/strict'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

async function openSettings(browser) {
  await browser.evaluate(`__click('设置', document.querySelector('.workspace-nav'))`)
  await browser.waitFor('document.querySelector(".settings-form").textContent.includes("API Key 已保存")')
}

test('settings cards share a row on wide screens and field actions stay aligned without narrow overflow', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture, { width: 1440, height: 1000 })
  try {
    await openSettings(browser)
    for (const width of [1440, 1280, 960, 800, 640, 540]) {
      await browser.setViewport({ width, height: 900 })
      const geometry = await browser.evaluate(`(() => {
        const rect = node => {const r=node.getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,height:r.height,centerY:r.top+r.height/2}};
        const root=document.querySelector('.settings-view'), form=root.querySelector('.settings-form');
        const heading=form.querySelector('.settings-field-heading'), row=form.querySelector('.settings-directory-row');
        return {left:rect(form),right:rect(root.querySelector('.config-packages')),
          label:rect(heading.querySelector('label')),save:rect(heading.querySelector('button')),provider:rect(form.querySelector('.settings-provider-select')),
          directory:rect(row.querySelector('input')),pick:rect(row.querySelector('button')),
          overflow:root.scrollWidth-root.clientWidth};
      })()`)
      if (width >= 1280) {
        assert.ok(geometry.left.right < geometry.right.left, `${width}px: settings cards must be side by side`)
        assert.ok(Math.abs(geometry.left.top - geometry.right.top) <= 1, 'cards start at the same height')
      } else assert.ok(geometry.right.top >= geometry.left.bottom, `${width}px: narrow cards must stack`)
      assert.ok(geometry.label.right < geometry.save.left, 'provider label is left of save')
      assert.ok(Math.abs(geometry.label.centerY - geometry.save.centerY) <= 1, 'provider label and save share one line')
      assert.ok(geometry.provider.top > geometry.save.bottom, 'provider dropdown is below its title and save')
      assert.ok(geometry.directory.right < geometry.pick.left, 'directory input is left of its picker')
      assert.ok(Math.abs(geometry.directory.centerY - geometry.pick.centerY) <= 1, 'directory input and picker share one line')
      assert.ok(geometry.overflow <= 1, `${width}px: settings must not overflow horizontally`)
      for (const key of ['save', 'provider', 'directory', 'pick']) assert.equal(geometry[key].height, 21, `${key} keeps the existing control height`)
    }
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})

test('Chinese provider dropdown preserves existing custom ids and submits selected provider values', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  try {
    await browser.evaluate(`__settings.provider='enterprise-local'`)
    await openSettings(browser)
    const provider = await browser.evaluate(`(() => {
      const node=document.querySelector('.settings-provider-select');
      return {tag:node.tagName,value:node.value,label:document.querySelector('label[for="settings-provider"]').textContent,
        choices:[...node.options].map(option=>option.value),password:document.querySelector('.settings-form input[type=password]').value};
    })()`)
    assert.equal(provider.tag, 'SELECT')
    assert.equal(provider.label, '模型提供商')
    assert.equal(provider.value, 'enterprise-local')
    assert.equal(provider.password, '')
    for (const choice of ['', 'openai', 'anthropic', 'google', 'deepseek', 'ttt-custom', 'enterprise-local']) assert.ok(provider.choices.includes(choice))
    await browser.evaluate(`__click('保存设置')`)
    await browser.waitFor('__calls.some(call=>call.command === "ai_settings_save")')
    assert.equal(await browser.evaluate('__calls.find(call=>call.command === "ai_settings_save").args.settings.provider'), 'enterprise-local')
    await browser.waitFor('!document.querySelector(".settings-provider-select").disabled')
    await browser.evaluate(`const select=document.querySelector('.settings-provider-select'); select.value='anthropic'; select.dispatchEvent(new Event('input',{bubbles:true})); __click('保存设置')`)
    await browser.waitFor('__calls.filter(call=>call.command === "ai_settings_save").length === 2')
    assert.equal(await browser.evaluate('__calls.filter(call=>call.command === "ai_settings_save")[1].args.settings.provider'), 'anthropic')
    assert.equal(await browser.evaluate('"apiKey" in __calls.filter(call=>call.command === "ai_settings_save")[1].args.settings'), false)
    await browser.waitFor('!document.querySelector(".settings-provider-select").disabled')
    await browser.evaluate(`document.querySelector('.settings-provider-select').value=''; __click('保存设置')`)
    await browser.waitFor('__calls.filter(call=>call.command === "ai_settings_save").length === 3')
    assert.equal(await browser.evaluate('__calls.filter(call=>call.command === "ai_settings_save")[2].args.settings.provider'), '')
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
