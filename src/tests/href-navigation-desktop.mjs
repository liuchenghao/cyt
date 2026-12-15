import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import http from 'node:http'

// Uses the running macOS desktop app and temporary test data; no model requests.
const project = await mkdtemp(path.join(tmpdir(), 'cypress-href-navigation-'))
const spec = 'cypress/e2e/href.cy.js'
const source = `describe('href', () => { it('link', () => { cy.visit('/'); cy.wait(1200); cy.get('a').should('have.attr', 'href', '/destination#route') }) })`
const server = http.createServer((request, response) => {
  const destination = request.url.startsWith('/destination')
  response.writeHead(200, { 'content-type': 'text/html' })
  response.end(`<!doctype html><html><head><title>${destination ? 'Destination' : 'Home'}</title></head><body><h1>${destination ? 'Target page' : 'Original page'}</h1><a href="/destination#route">Go</a><input type="password" value="private-password"><input value="private-form"></body></html>`)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${server.address().port}`
let running
let runError
let settled = false
async function call(command, args = {}) {
  const response = await fetch('http://127.0.0.1:14721/call', {
    method: 'POST', headers: { origin: 'http://localhost:14720', 'content-type': 'application/json' },
    body: JSON.stringify({ command, args }), signal: AbortSignal.timeout(90000),
  })
  const result = await response.json()
  if (!result.ok) throw new Error(result.error)
  return result.data
}
try {
  await mkdir(path.join(project, 'cypress/e2e'), { recursive: true })
  await writeFile(path.join(project, 'cypress.config.js'), `export default {e2e:{baseUrl:'${baseUrl}',supportFile:false}}`)
  await writeFile(path.join(project, spec), source)
  const request = { project, specs: [spec], browser: 'webview://tauri', headless: false, keepOpen: true }
  const first = await call('run_specs', { request })
  assert.equal(first.passed, 1, JSON.stringify(first))
  const destination = await call('navigate_test_page', { url: baseUrl + '/destination#route' })
  assert.equal(destination.url, baseUrl + '/destination#route')
  assert.equal(destination.title, 'Destination')
  assert.match(destination.html, /Target page/)
  for (const value of ['private-password', 'private-form']) assert.equal(JSON.stringify(destination).includes(value), false)
  await assert.rejects(call('navigate_test_page', {url:'javascript:alert(1)'}), /HTTP/)
  await assert.rejects(call('navigate_test_page', {url:'https://user:secret@example.test/'}), /凭据/)
  assert.equal(await readFile(path.join(project, spec), 'utf8'), source)
  console.log('PASS: completed run → real href destination/hash route → redacted page evidence; source unchanged; unsafe URLs rejected')

  running = call('run_specs', { request })
  running.then(() => { settled = true }, error => { runError = error; settled = true })
  await new Promise(resolve => setTimeout(resolve, 200))
  if (runError) throw runError
  assert.equal(settled, false, 'the verification run must still be active')
  await assert.rejects(call('navigate_test_page', {url:baseUrl+'/destination'}), /暂停/)
  await call('pause_run')
  const paused = await call('navigate_test_page', {url:baseUrl+'/destination'})
  assert.equal(paused.title, 'Destination')
  assert.equal(settled, false, 'navigation must not automatically resume a paused run')
  await call('stop_run')
  const stopped = await running
  assert.equal(stopped.cancelled, true)
  assert.equal(await readFile(path.join(project, spec), 'utf8'), source)
  console.log('PASS: unpaused navigation rejected → acknowledged pause → actual navigation → run remains paused → explicit stop cancels')
} finally {
  if (running && !settled && !runError) { await call('stop_run').catch(() => {}); await running.catch(() => {}) }
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await rm(project, { recursive: true, force: true })
}
