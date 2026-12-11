import assert from 'node:assert/strict'
import test from 'node:test'
import { createOverrideStore } from '../runner-overrides.js'

test('overrides accumulate from the current version, isolate projects and restore disk execution', () => {
  let project = '/one'
  const store = createOverrideStore(() => project)
  const spec = 'cypress/e2e/home.cy.js'
  store.set(spec, { original: 'disk', updated: 'first' })
  store.set(spec, { original: 'first', updated: 'second' })
  assert.deepEqual(store.get(spec), { original: 'disk', updated: 'second' })
  assert.throws(() => store.set(spec, { original: 'first', updated: 'stale' }), /过期/)
  assert.deepEqual(store.selected([spec, 'other.cy.js']), { [spec]: 'second' })
  project = '/two'
  assert.equal(store.get(spec), null)
  assert.deepEqual(store.selected([spec]), {})
  store.set(spec, { original: 'other disk', updated: 'other overlay' })
  project = '/one'
  assert.equal(store.get(spec).updated, 'second')
  assert.equal(store.restore(spec), true)
  assert.deepEqual(store.selected([spec]), {})
  project = '/two'
  assert.equal(store.get(spec).updated, 'other overlay')
})
