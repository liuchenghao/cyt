import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

test('certificate warning does not stretch the toolbar and remains visible below it', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await waitFor('document.querySelector(".bar select").options.length === 1')
    for (const width of [1360, 1100, 900]) {
      await js(`document.querySelector('.shell').style.width = '${width}px'`)
      const before = await js('document.querySelector(".bar").getBoundingClientRect().height')
      await js(`document.querySelector('.bar .certificate-policy input').click()`)
      const after = await js('document.querySelector(".bar").getBoundingClientRect().height')
      assert.ok(after <= before + 1, `warning stretched toolbar at ${width}px: ${before} → ${after}`)
      assert.equal(await js('document.querySelector(".bar .certificate-warning") === null'), true, 'long risk text must not be a toolbar item')
      assert.equal(await js(`(() => {
        const warning = document.querySelector('.main .certificate-warning');
        const bar = document.querySelector('.bar').getBoundingClientRect();
        return !warning.hidden && warning.getBoundingClientRect().top >= bar.bottom;
      })()`), true, 'risk warning stays visible below the controls')
      assert.equal(await js('document.querySelector(".bar").scrollWidth <= document.querySelector(".bar").clientWidth + 1'), true)
      assert.equal(await js('document.querySelector(".panel").getBoundingClientRect().height > 100'), true, 'log keeps the flexible grid row')
      await js(`document.querySelector('.bar .certificate-policy input').click()`)
      assert.equal(await js('document.querySelector(".main .certificate-warning").hidden'), true)
    }
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
