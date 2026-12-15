import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hrefFromSteps, resolveHref } from '../href-navigation.js'

test('the last literal href assertion selects the navigation target without altering commands', () => {
  const steps = [{command:'visit "/"'}, {command:'should "have.attr", "href", "//www.imsilkroad.com/db/#/home"'},
    {command:'and "have.attr", "href", "//www.imsilkroad.com/news/category/yidaiyiludajiangtang"'}]
  const original = JSON.stringify(steps)
  assert.equal(hrefFromSteps(steps), '//www.imsilkroad.com/news/category/yidaiyiludajiangtang')
  assert.equal(JSON.stringify(steps), original)
  assert.equal(hrefFromSteps([{command:'should "have.attr", "title", "not a URL"'}, {command:'should invalid'}]), '')
  assert.equal(hrefFromSteps([]), '')
})

test('href resolution inherits protocol and supports relative paths while rejecting unsafe targets', () => {
  assert.equal(resolveHref('//www.imsilkroad.com/db/#/home', 'https://www.cnfin.com/'), 'https://www.imsilkroad.com/db/#/home')
  assert.equal(resolveHref('/news?category=1#latest', 'https://www.cnfin.com/'), 'https://www.cnfin.com/news?category=1#latest')
  assert.equal(resolveHref('https://example.test/', ''), 'https://example.test/')
  for (const url of ['javascript:alert(1)', 'data:text/html,test', 'file:///tmp/page', 'https://user:secret@example.test/']) {
    assert.throws(() => resolveHref(url, 'https://www.cnfin.com/'), /HTTP\(S\)/)
  }
  assert.throws(() => resolveHref('/relative', ''), /baseUrl/)
  assert.throws(() => resolveHref('https://example.test/' + 'a'.repeat(8192), ''), /8192/)
})
