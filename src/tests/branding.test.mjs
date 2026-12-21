import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

const version = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version

test('runner shows ttt, its actual package version and the loaded brass icon', async () => {
  const browser = await openBrowser(fixture)
  try {
    await browser.waitFor('document.querySelector(".brand img").complete && document.querySelector(".brand img").naturalWidth > 0')
    const brand = await browser.evaluate(`({title:document.title,name:document.querySelector('.brand-name').textContent,
      version:document.querySelector('.ver').textContent,alt:document.querySelector('.brand img').alt,
      width:document.querySelector('.brand img').naturalWidth,favicon:document.querySelector('link[rel="icon"]').href})`)
    assert.equal(brand.title, 'ttt')
    assert.equal(brand.name, 'ttt')
    assert.equal(brand.version, version)
    assert.equal(brand.alt, 'ttt')
    assert.equal(brand.width, 128)
    assert.match(brand.favicon, /ttt-icon\.png/)
    assert.deepEqual(browser.exceptions, [])
  } finally {
    await browser.close()
  }
})
