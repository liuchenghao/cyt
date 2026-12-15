import assert from 'node:assert/strict'
import http from 'node:http'

// Requires the current macOS desktop app. Images must not prevent reading a ready DOM.
const server = http.createServer((request, response) => {
  if (request.url === '/never-finishes.png') return // Deliberately leave this image pending until cleanup.
  const reply = () => {
    response.writeHead(200, { 'content-type': 'text/html' })
    const title = request.url.startsWith('/delayed') ? 'Delayed navigation' : 'Slow resource probe'
    response.end(`<!doctype html><html><head><title>${title}</title></head><body><h1>Ready content</h1><a href="/next">Next</a><input type="password" value="private-password"><input type="hidden" value="private-token"><input value="private-form"><img src="/never-finishes.png"></body></html>`)
  }
  if (request.url.startsWith('/delayed')) setTimeout(reply, 1800).unref()
  else reply()
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${server.address().port}`
const started = Date.now()
try {
  const response = await fetch('http://127.0.0.1:14721/call', {
    method: 'POST', headers: { origin: 'http://localhost:14720', 'content-type': 'application/json' },
    body: JSON.stringify({ command: 'probe_page_url', args: { url } }), signal: AbortSignal.timeout(45000),
  })
  const result = await response.json()
  assert.equal(result.ok, true, `DOM is ready but an image is still pending: ${result.error}`)
  assert.ok(Date.now() - started < 10000, 'capture should not wait for every image to finish')
  assert.equal(result.data.url, url + '/')
  assert.equal(result.data.title, 'Slow resource probe')
  assert.equal(result.data.readyState, 'interactive')
  assert.match(result.data.html, /Ready content/)
  assert.ok(result.data.links.some(link => link.text === 'Next'))
  for (const secret of ['private-password', 'private-token', 'private-form']) assert.equal(JSON.stringify(result.data).includes(secret), false)
  console.log(`PASS: ready DOM with a never-finishing image captured in ${Date.now() - started} ms; form data remains redacted`)
  const delayed = await fetch('http://127.0.0.1:14721/call', {
    method: 'POST', headers: { origin: 'http://localhost:14720', 'content-type': 'application/json' },
    body: JSON.stringify({ command: 'probe_page_url', args: { url: url + '/delayed#route' } }), signal: AbortSignal.timeout(45000),
  })
  const next = await delayed.json()
  assert.equal(next.ok, true, next.error)
  assert.equal(next.data.url, url + '/delayed#route')
  assert.equal(next.data.title, 'Delayed navigation', 'a reused window must not return the previous document')
  assert.equal(next.data.readyState, 'interactive')
  console.log('PASS: slow navigation in a reused probe window returns fresh evidence, including hash routes')
} finally {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
