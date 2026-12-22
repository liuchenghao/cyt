import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'darwin') throw new Error('ATS native verification requires macOS and Xcode command line tools')
const root = fileURLToPath(new URL('../../', import.meta.url))
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ttt-ats-'))
const servers = [], children = new Set()
const config = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'))
const customPlist = path.join(root, 'src-tauri', config.bundle.macOS.infoPlist || 'Info.plist')
const verificationPlist = process.env.TTT_TEST_ATS_PLIST || customPlist
const policy = fs.existsSync(verificationPlist) ? JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', verificationPlist], { encoding: 'utf8' })).NSAppTransportSecurity || {} : {}

function bundle(name, transportPolicy) {
  const directory = path.join(temporary, `${name}.app/Contents`)
  fs.mkdirSync(path.join(directory, 'MacOS'), { recursive: true })
  const binary = path.join(directory, 'MacOS/ats-probe')
  fs.copyFileSync(path.join(temporary, 'ats-probe'), binary)
  fs.chmodSync(binary, 0o755)
  const plist = { CFBundleIdentifier: `local.ttt.ats-${name}`, CFBundleName: 'ATS verification', CFBundleExecutable: 'ats-probe', CFBundlePackageType: 'APPL', NSAppTransportSecurity: transportPolicy }
  const file = path.join(directory, 'Info.plist')
  fs.writeFileSync(file, JSON.stringify(plist))
  execFileSync('/usr/bin/plutil', ['-convert', 'xml1', file])
  return binary
}
function probe(binary, url, session = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [url, ...(session ? ['--session'] : [])], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.add(child)
    let output = '', error = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error('ATS subprocess timed out')) }, 20000)
    child.stdout.on('data', data => { output = (output + data).slice(-16000) })
    child.stderr.on('data', data => { error = (error + data).slice(-2000) })
    child.on('error', reject)
    child.on('close', code => {
      clearTimeout(timer); children.delete(child)
      if (code !== 0) return reject(new Error(`ATS subprocess exited ${code}: ${error}`))
      try { resolve(JSON.parse(output)) } catch { reject(new Error('ATS subprocess returned invalid JSON')) }
    })
  })
}
async function listen(server) {
  servers.push(server)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return server.address().port
}
try {
  execFileSync('xcrun', ['swiftc', '-swift-version', '5', path.join(root, 'src/tests/ats-probe.swift'), '-o', path.join(temporary, 'ats-probe')], { timeout: 120000, stdio: 'pipe' })
  const port = await listen(http.createServer((_, response) => {
    response.setHeader('content-type', 'text/html')
    response.end('<!doctype html><html><body><h1>ATS loopback marker</h1></body></html>')
  }))
  // A dotted hostname is required: ATS exempts localhost and numeric loopback URLs.
  // This hostname resolves to our owned loopback server, never a business website.
  const url = `http://127.0.0.1.nip.io:${port}/`
  const strict = bundle('strict', {})
  const configured = bundle('configured', policy)
  const blocked = await probe(strict, url)
  console.log('Default WebView:', JSON.stringify(blocked))
  assert.equal(blocked.ok, false, 'the baseline must reproduce the ATS block, not an unrelated network failure')
  assert.equal(blocked.domain, 'NSURLErrorDomain')
  assert.equal(blocked.code, -1022)
  const allowed = await probe(configured, url)
  console.log('Configured WebView:', JSON.stringify(allowed))
  assert.equal(allowed.ok, true, `HTTP web content must load: ${allowed.error}`)
  assert.match(allowed.text, /ATS loopback marker/)
  assert.deepEqual(allowed.transportPolicy, policy)
  const session = await probe(configured, url, true)
  assert.equal(session.ok, false, 'the exception must not allow arbitrary Foundation networking')
  assert.equal(session.code, -1022)

  const key = path.join(temporary, 'key.pem'), cert = path.join(temporary, 'cert.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' })
  const tlsPort = await listen(https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_, response) => response.end('<html><body>Untrusted certificate</body></html>')))
  const tls = await probe(configured, `https://localhost:${tlsPort}/`)
  assert.equal(tls.ok, false, 'allowing HTTP content must not trust a self-signed HTTPS certificate')
  assert.equal(tls.domain, 'NSURLErrorDomain')
  assert.ok(tls.code >= -1206 && tls.code <= -1200, JSON.stringify(tls))
  console.log('PASS: ATS default rejects HTTP, configured WebView loads HTTP, URLSession stays restricted and untrusted HTTPS is rejected; installed app and system trust untouched')
} finally {
  for (const child of children) child.kill()
  for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  fs.rmSync(temporary, { recursive: true, force: true })
}
