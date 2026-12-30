import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Validate a reviewed failure manifest against raw evidence. A successful audit
// confirms the recorded outcomes; it does not turn expected failures into passes.
export function verifyHistory(evidence, expected) {
  const { summary, events, tasks } = evidence
  assert.equal(summary.cancelled, false, 'run was cancelled')
  assert.ok(!summary.interruption, `run was interrupted: ${summary.interruption}`)
  assert.ok(!summary.report && !summary.reportError, 'manual runs must not create round reports')
  assert.equal(summary.tests.length, expected.cases, 'case count changed')
  assert.equal(summary.passed, expected.passed, 'pass count changed')
  assert.equal(summary.failed, expected.failures.length, 'failure count changed')
  const key = t => JSON.stringify([t.spec, t.name ?? t.test])
  const tests = new Map(summary.tests.map(t => [key(t), t]))
  assert.equal(tests.size, expected.cases, 'duplicate case identity')
  const specs = [...new Set(summary.tests.map(t => t.spec))].sort()
  assert.deepEqual(specs, Object.keys(expected.sourceChecksums).sort(), 'spec inventory changed')
  assert.equal(summary.passed + summary.failed, expected.cases, 'totals disagree')
  const failures = summary.tests.filter(t => t.status === 'failed').map(({ spec, name, error }) => ({ spec, name, error }))
  assert.deepEqual(failures, expected.failures.map(({ spec, name, error }) => ({ spec, name, error })), 'failure identity, line or error changed')
  const terminals = events.filter(e => e.phase === 'test' && ['passed', 'failed', 'cancelled', 'pending'].includes(e.status))
  assert.equal(terminals.length, expected.cases, 'missing or duplicate terminal events')
  assert.equal(new Set(terminals.map(key)).size, expected.cases, 'duplicate terminal case identity')
  for (const event of terminals) {
    const test = tests.get(key(event))
    assert.ok(test, 'terminal event has no result')
    assert.equal(event.status, test.status, 'terminal event and result disagree')
    assert.ok(['passed', 'failed'].includes(test.status), 'non-final case status')
    assert.equal(test.attempts.length, 1, 'manual run retried a case')
    assert.equal(test.attempts[0].attempt, 1)
    assert.equal(test.attempts[0].status, test.status)
    assert.equal(test.attempts[0].error ?? null, test.error ?? null)
    assert.equal(test.flaky, false)
    if (test.status === 'failed') assert.equal(event.detail, test.error)
    else assert.ok(!test.error, 'passed case retains an error')
  }
  const taskEvents = events.filter(e => e.command.startsWith('task '))
  assert.deepEqual(tasks, taskEvents, 'task subset differs from raw command events')
  assert.equal(tasks.filter(t => t.status === 'passed').length, expected.successfulTasks, 'completed task count changed')
  const successful = tasks.filter(t => t.status === 'passed')
  assert.equal(new Set(successful.map(t => t.id)).size, successful.length, 'task completion counted twice')
  for (const task of successful) {
    assert.equal(tasks.filter(t => t.id === task.id && t.status === 'running').length, 1, 'task has no unique start')
  }
  return { specs: specs.length, cases: tests.size, passed: summary.passed, failed: summary.failed, successfulTasks: successful.length }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , resultFile, expectedFile, project] = process.argv
  assert.ok(resultFile && expectedFile, 'usage: node scripts/verify-v6-history.mjs result.json reviewed-manifest.json [project]')
  const expected = JSON.parse(readFileSync(expectedFile, 'utf8'))
  const result = verifyHistory(JSON.parse(readFileSync(resultFile, 'utf8')), expected)
  if (project) {
    for (const [file, hash] of Object.entries(expected.sourceChecksums)) {
      assert.equal(createHash('sha256').update(readFileSync(resolve(project, file))).digest('hex'), hash, `source changed: ${file}`)
    }
  }
  console.log(JSON.stringify({ verified: true, ...result, sourceHashesVerified: Boolean(project) }))
}
