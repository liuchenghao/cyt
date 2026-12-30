import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const interpreter = readFileSync(new URL('../../core/src/v5-plan.js', import.meta.url), 'utf8')
const lit = value => ({ op: 'lit', value })
const variable = name => ({ op: 'var', name })
const member = (target, key) => ({ op: 'member', target, key: lit(key) })
const method = (target, name, ...args) => ({ op: 'method', target, name, args })
const expr = value => ({ op: 'expr', value, line: 40 })
const expect = (value, name, expected) => ({ op: 'expect', value, name, args: [expected], line: 33 })
function fixture() {
  let clicks = 0, writes = 0
  class Node {}
  class HTMLElement extends Node { click() { clicks++ } }
  class HTMLInputElement extends HTMLElement {}
  class NodeList extends Array {}
  const button = new HTMLElement()
  const storage = { getItem: () => null, setItem: () => writes++, clear: () => writes++, removeItem: () => writes++ }
  const window = { localStorage: storage, sessionStorage: storage }
  const document = new Node()
  document.querySelector = () => button
  window.document = document
  const context = vm.createContext({ window, document, Node, HTMLElement, HTMLInputElement, NodeList, TextEncoder, localStorage: storage, sessionStorage: storage })
  new vm.Script(`${interpreter}\nthis.run = runV5`).runInContext(context)
  const run = body => context.run({ kind: 'windowTask', parameter: 'w', body }, null, {})
  return { run, context, button, effects: () => ({ clicks, writes }) }
}
const button = method(member(variable('w'), 'document'), 'querySelector', lit('button'))
const click = expr(method(button, 'click'))
const write = expr(method(member(variable('w'), 'localStorage'), 'setItem', lit('key'), lit('value')))

test('V6 failed typed assertions preserve source line and stop every later effect', () => {
  for (const assertion of [
    expect(lit(false), 'eq', lit(true)),
    expect(lit(1), 'be.gt', lit('0')),
    expect(lit(['a']), 'have.members', lit(['b'])),
    expect(button, 'deep.equal', button),
    expect(lit([1]), 'have.property', lit('length')),
  ]) {
    const f = fixture()
    const result = f.run([assertion, click, write, { op: 'cookie', name: 'cookie', value: lit('value') }, { op: 'task', name: 'never', value: lit(null) }])
    assert.equal(result.error, undefined)
    assert.equal(result.checks.length, 1)
    assert.equal(result.checks[0].line, 33)
    assert.equal(result.checks[0].passed, false)
    assert.equal(result.tasks.length, 0)
    assert.deepEqual(f.effects(), { clicks: 0, writes: 0 })
  }
})

test('V6 allowed effects retain source order after a successful guard', () => {
  const f = fixture()
  const result = f.run([expect(lit(1), 'be.gt', lit(0)), click, write, { op: 'cookie', value: lit('cookie') }, { op: 'task', value: lit('task') }])
  assert.equal(result.error, undefined)
  assert.equal(result.checks[0].passed, true)
  assert.deepEqual(f.effects(), { clicks: 1, writes: 1 })
  assert.deepEqual(Array.from(result.tasks, t => t.value), ['cookie', 'task'])
})

test('V6 pure callbacks cannot hide native effects in a returned expression', () => {
  const f = fixture()
  const fn = { op: 'lambda', params: [], body: [{ op: 'return', value: method(button, 'click') }] }
  const result = f.run([{ op: 'declare', name: 'fn', value: fn }, expr({ op: 'call', target: variable('fn'), args: [] })])
  assert.match(result.error, /纯辅助函数和遍历不能执行页面副作用/)
  assert.equal(f.effects().clicks, 0)
})

test('V6 computed collections and logs enforce output limits', () => {
  const f = fixture()
  const tooLarge = method(lit(Array(1000).fill('x'.repeat(1100))), 'join', lit(''))
  const result = f.run([{ op: 'return', value: tooLarge }])
  assert.match(result.error, /1 MiB/)
  assert.deepEqual(f.effects(), { clicks: 0, writes: 0 })
})

test('V6 cookie objects support strict null and undefined presence checks in either order', () => {
  for (const missing of [lit(null), { op: 'undefined' }]) {
    for (const name of ['===', '!==']) {
      for (const reversed of [false, true]) {
        const value = lit({ name: 'token', value: 'present' })
        const [left, right] = reversed ? [missing, value] : [value, missing]
        const result = fixture().run([expect({ op: 'binary', name, left, right }, 'eq', lit(name === '!=='))])
        assert.equal(result.error, undefined)
        assert.equal(result.checks[0].passed, true)
      }
    }
  }
})
