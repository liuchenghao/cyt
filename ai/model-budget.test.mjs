import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { AiController } from './controller.mjs'

function makeSession({ responses, model = { provider: 'configured', id: 'configured-model' } }) {
  let text = ''
  let promptCount = 0
  return {
    messages: [], model,
    subscribe() { return () => {} },
    setActiveToolsByName(names) { assert.deepEqual(names, []) },
    async prompt() {
      const response = responses[promptCount++]
      if (response.stopReason) this.messages.push({ role: 'assistant', stopReason: response.stopReason })
      text = response.text
    },
    getLastAssistantText() { return text },
    dispose() {},
  }
}

test('repairs a non-empty validation failure without losing the selected model session', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cypress-model-repair-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  fs.mkdirSync(path.join(directory, 'cypress/e2e'), { recursive: true })
  const spec = 'cypress/e2e/repair.cy.js'
  fs.writeFileSync(path.join(directory, spec), '')
  const valid = { summary: '生成保守用例', specPath: spec, original: '', updated: "describe('页面', () => { it('首页', () => { cy.visit('/') }) })", pageScript: '' }
  const session = makeSession({ responses: [
    { stopReason: 'toolUse', text: '' },
    { stopReason: 'stop', text: JSON.stringify({ ...valid, updated: '' }) },
    { stopReason: 'stop', text: JSON.stringify(valid) },
  ] })
  const events = []
  const controller = new AiController({ home: path.join(directory, 'settings'), createSession: async () => session, emit: event => events.push(event) })
  const result = await controller.dispatch('ai_adjust', { id: 'repair', project: directory, spec, instruction: '生成首页用例' })
  assert.equal(result.updated, valid.updated)
  assert.ok(events.some(event => event.data.type === 'repairing'))
})

test('configured model finalizes a proposal after exhausting read tools', { timeout: 15000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cypress-model-budget-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  fs.mkdirSync(path.join(directory, 'cypress/e2e'), { recursive: true })
  const spec = 'cypress/e2e/budget.cy.js'
  const proposal = { summary: '生成标题检查', specPath: spec, original: '', updated: "it('title', () => { cy.visit('/'); cy.get('h1').should('exist') })", pageScript: '' }
  const requests = []
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', data => { body += data })
    request.on('end', () => {
      const input = JSON.parse(body)
      requests.push(input)
      const toolsEnabled = input.tools?.length > 0
      const toolCall = index => ({ index, id: `read-${index}`, type: 'function', function: { name: 'project_list', arguments: '{"path":"."}' } })
      const delta = toolsEnabled
        ? { role: 'assistant', tool_calls: Array.from({ length: 33 }, (_, i) => toolCall(i)) }
        : { role: 'assistant', content: JSON.stringify(proposal) }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ id: 'budget', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`)
      response.end(`data: ${JSON.stringify({ id: 'budget', choices: [{ index: 0, delta: {}, finish_reason: toolsEnabled ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const events = []
  const controller = new AiController({ home: path.join(directory, 'settings'), emit: event => events.push(event), timeoutMs: 10000 })
  controller.settings.save({ provider: 'configured-budget', model: 'agnes-test-model', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'test-token' })
  const result = await controller.dispatch('ai_generate', { id: 'budget', project: directory, spec, instruction: '生成标题用例' })
  assert.equal(result.updated, proposal.updated)
  assert.equal(requests.length, 3, 'two bounded tool rounds, then one final answer without tools')
  assert.ok(requests.every(request => request.model === 'agnes-test-model'))
  assert.ok(!requests.at(-1).tools?.length)
  assert.ok(events.some(event => event.data.type === 'model' && event.data.model === 'agnes-test-model'))
  assert.ok(events.some(event => event.data.type === 'finalizing'))
})
