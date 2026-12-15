import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import https from 'node:https'

// Requires the current debug desktop app and Vite :14720. No model or system trust changes.
const temporary = await mkdtemp(path.join(tmpdir(), 'cypress-certificates-'))
const project = path.join(temporary, 'project')
const spec = 'cypress/e2e/certificate.cy.js'
const key = path.join(temporary, 'key.pem')
const cert = path.join(temporary, 'cert.pem')
let server
async function call(command, args = {}) {
  const response = await fetch('http://127.0.0.1:14721/call', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost:14720' },
    body: JSON.stringify({ command, args }), signal: AbortSignal.timeout(90000),
  })
  const result = await response.json()
  if (!result.ok) throw new Error(result.error)
  return result.data
}
try {
  const info = await call('app_info')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' })
  server = https.createServer({ key: await readFile(key), cert: await readFile(cert) }, (_, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<!doctype html><html><head><title>Certificate test</title></head><body><h1>Certificate page</h1></body></html>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `https://127.0.0.1:${server.address().port}`
  await mkdir(path.join(project, 'cypress/e2e'), { recursive: true })
  await writeFile(path.join(project, 'cypress.config.js'), `export default {e2e:{baseUrl:'${url}'}}`)
  await writeFile(path.join(project, spec), `describe('certificate', () => { it('loads', () => { cy.visit('/'); cy.get('h1').should('have.text', 'Certificate page') }) })`)

  // Missing option is strict, and disabling after bypass must reject the same certificate again.
  await assert.rejects(call('probe_page_url', { url }), /证书|安全连接/)
  const page = await call('probe_page_url', { url, ignoreCertificateErrors: true })
  assert.match(page.html, /Certificate page/)
  await assert.rejects(call('probe_page_url', { url, ignoreCertificateErrors: false }), /证书|安全连接/)
  await assert.rejects(call('probe_page_url', { url, ignoreCertificateErrors: 'true' }), /布尔/)
  console.log('PASS: WebView probe: omitted/off rejects → on captures → off rejects again')

  for (const browser of info.browsers) {
    const base = { project, specs: [spec], browser: browser.path, headless: true, keepOpen: true }
    const strict = await call('run_specs', { request: base })
    assert.equal(strict.failed, 1, `${browser.label} default must reject: ${JSON.stringify(strict)}`)
    const allowed = await call('run_specs', { request: { ...base, ignoreCertificateErrors: true } })
    assert.equal(allowed.failed, 0, `${browser.label} on: ${JSON.stringify(allowed)}`)
    assert.equal(allowed.passed, 1)
    if (browser.name === 'webview') {
      const page = await call('navigate_test_page', {url:url+'/target'})
      assert.match(page.html, /Certificate page/)
    }
    const disabled = await call('run_specs', { request: { ...base, ignoreCertificateErrors: false } })
    assert.equal(disabled.failed, 1, `${browser.label} off must not reuse insecure session: ${JSON.stringify(disabled)}`)
    console.log(`PASS: ${browser.label} run: default rejects → on passes → off rejects again (held session)`)
    for (let attempt = 0; attempt < 2; attempt++) {
      const fresh = await call('run_specs', { request: { ...base, keepOpen: false, ignoreCertificateErrors: true } })
      assert.equal(fresh.failed, 0, `${browser.label} closing-window reuse: ${JSON.stringify(fresh)}`)
      assert.equal(fresh.passed, 1)
    }
    console.log(`PASS: ${browser.label} two consecutive headless runs after closing the held window`)
    await call('stop_run')
  }
} finally {
  await call('stop_run').catch(() => {})
  if (server) {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
  await rm(temporary, { recursive: true, force: true })
}
