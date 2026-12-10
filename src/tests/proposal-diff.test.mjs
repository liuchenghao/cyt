import assert from 'node:assert/strict'
import { test } from 'node:test'
import { diffLines } from '../proposal-diff.js'

test('diff shows inserted, removed and surrounding unchanged source', () => {
  assert.deepEqual(diffLines('a\nb\nc', 'a\nx\nc'), [
    { kind: 'context', text: 'a' }, { kind: 'removed', text: 'b' },
    { kind: 'added', text: 'x' }, { kind: 'context', text: 'c' },
  ])
})

test('diff handles a new spec, deleted contents and identical files', () => {
  assert.deepEqual(diffLines('', 'it()'), [{ kind: 'added', text: 'it()' }])
  assert.deepEqual(diffLines('it()', ''), [{ kind: 'removed', text: 'it()' }])
  assert.deepEqual(diffLines('a\nb', 'a\nb'), [])
})

test('large generated files do not require a quadratic diff matrix', () => {
  const original = Array.from({ length: 10000 }, (_, i) => `line ${i}`).join('\n')
  const updated = original.replace('line 5000\n', 'changed\n')
  const lines = diffLines(original, updated)
  assert.equal(lines.filter((line) => line.kind === 'removed').length, 1)
  assert.equal(lines.filter((line) => line.kind === 'added').length, 1)
})
