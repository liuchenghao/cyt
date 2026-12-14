import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

test('opening a project does not reference the removed project label', { timeout: 15000 }, async () => {
  const browser = await openBrowser(fixture)
  try {
    await browser.evaluate(`document.querySelector('input[aria-label="项目目录"]').value = '/project'; __click('打开')`)
    await browser.waitFor('document.querySelectorAll(".spec input").length === 1')
    await new Promise(resolve => setTimeout(resolve, 50))
    const staleReference = browser.exceptions.find(error => error.exception?.description?.includes('projectLabel'))
    assert.equal(staleReference, undefined, staleReference?.exception?.description)
  } finally {
    await browser.close()
  }
})
