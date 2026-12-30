import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyHistory } from '../../scripts/verify-v6-history.mjs'

function fixture() {
  const spec = 'cypress/e2e/original.cy.js'
  const error = '第 33 行：第 1 条 expect：实际为 false，期望 eq true'
  const result = (name, status) => ({ spec, name, status, error: status === 'failed' ? error : null, flaky: false,
    attempts: [{ attempt: 1, status, error: status === 'failed' ? error : null }] })
  const tests = [result('pass', 'passed'), result('fail', 'failed')]
  const task = status => ({ id: 1, phase: 'command', status, spec, test: 'pass', command: 'task "log"', detail: '' })
  const tasks = [task('running'), task('passed')]
  const events = [...tasks, ...tests.map((t, i) => ({ id: i + 2, phase: 'test', spec, test: t.name, command: '', status: t.status, detail: t.error ?? '' }))]
  return { evidence: { summary: { cancelled: false, passed: 1, failed: 1, tests }, tasks, events },
    expected: { cases: 2, passed: 1, successfulTasks: 1, sourceChecksums: { [spec]: 'hash' }, failures: [{ spec, name: 'fail', error }] } }
}

test('V6 evidence audit preserves reviewed failures and counts only completed tasks', () => {
  const { evidence, expected } = fixture()
  assert.deepEqual(verifyHistory(evidence, expected), { specs: 1, cases: 2, passed: 1, failed: 1, successfulTasks: 1 })
})

test('V6 evidence audit rejects changed failure signatures and inconsistent terminal records', () => {
  for (const mutate of [
    e => { e.summary.tests[1].name = 'a different failing test' },
    e => { e.summary.tests[1].error = '第 34 行：another failure' },
    e => { e.events.pop() },
    e => { e.events.push({ ...e.events.at(-1) }) },
    e => { e.summary.tests[1].attempts[0].status = 'passed' },
    e => { e.summary.tests[0].status = 'pending' },
    e => { e.summary.interruption = 'parser rejected the file' },
    e => { e.summary.report = { directory: 'round-1' } },
    e => { e.tasks = e.tasks.filter(t => t.status === 'passed') },
    e => { e.summary.cancelled = true },
  ]) {
    const { evidence, expected } = fixture()
    mutate(evidence)
    assert.throws(() => verifyHistory(evidence, expected))
  }
})
