import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import http from 'node:http'

// Uses the running desktop app with temporary data; no AI or business projects.
const project = await mkdtemp(path.join(tmpdir(), 'ttt-visit-navigation-'))
const spec = 'cypress/e2e/visit.cy.js'
let loads = 0
const server = http.createServer((request, response) => {
  if (request.url !== '/share/index.html') {
    response.writeHead(404)
    return response.end()
  }
  loads++
  response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  response.end(`<!doctype html><title>Article</title><body data-load="${loads}"><h1>Article</h1></body>`)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${server.address().port}`
try {
  await mkdir(path.join(project, 'cypress/e2e'), { recursive: true })
  await writeFile(path.join(project, 'cypress.config.js'), `export default {e2e:{baseUrl:${JSON.stringify(baseUrl)},testIsolation:false,supportFile:false}}`)
  await writeFile(path.join(project, spec), `
describe('visit navigation', () => {
  beforeEach(() => { cy.visit('/share/index.html#/article/1') })
  it('first visit', () => {
    cy.get('h1').should('have.text', 'Article')
    cy.get('body').should('have.attr', 'data-load', '1')
  })
  it('same hash creates a new document', () => {
    cy.get('body').should('have.attr', 'data-load', '2')
  })
  it('changed hash also creates a new document', () => {
    cy.get('body').should('have.attr', 'data-load', '3')
    cy.visit('/share/index.html#/article/2')
    cy.get('body').should('have.attr', 'data-load', '4')
    cy.location('hash').should('eq', '#/article/2')
  })
  it('returning to a hash and explicit reload both reload', () => {
    cy.get('body').should('have.attr', 'data-load', '5')
    cy.reload()
    cy.get('body').should('have.attr', 'data-load', '6')
  })
})`)
  const response = await fetch('http://127.0.0.1:14721/call', {
    method: 'POST', headers: { origin: 'http://localhost:14720', 'content-type': 'application/json' },
    body: JSON.stringify({ command: 'run_specs', args: { request: {
      project, specs: [spec], browser: 'webview://tauri', headless: false, keepOpen: true, manual: true,
    } } }), signal: AbortSignal.timeout(90000),
  })
  const result = await response.json()
  assert.equal(result.ok, true, result.error)
  const summary = { passed: result.data.passed, failed: result.data.failed, tests: result.data.tests }
  assert.equal(summary.failed, 0, JSON.stringify(summary))
  assert.equal(summary.passed, 4, JSON.stringify(summary))
  assert.equal(loads, 6, 'each visit/reload must load a fresh document')
  console.log('PASS: repeated hash visit, changed hash, return visit and reload: 4 passed, 6 fresh documents')
} finally {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await rm(project, { recursive: true, force: true })
}
