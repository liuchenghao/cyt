import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

async function fixture(t, packages) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttt-runtime-sources-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const folder of ['scripts', 'ai', 'src', '.agents/skills', 'examples/kitchen', 'target/app-runtime']) {
    fs.mkdirSync(path.join(root, folder), { recursive: true })
  }
  fs.copyFileSync(new URL('../scripts/runtime-resources.mjs', import.meta.url), path.join(root, 'scripts/runtime-resources.mjs'))
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.0.0', dependencies: {} }))
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ packages }))
  fs.writeFileSync(path.join(root, 'target/app-runtime/previous-build'), 'keep until dependencies are valid')
  const { prepareRuntimeSources } = await import(pathToFileURL(path.join(root, 'scripts/runtime-resources.mjs')).href)
  const install = (relative, metadata = { name: relative.split('/').at(-1), version: '1.0.0' }) => {
    fs.mkdirSync(path.join(root, relative), { recursive: true })
    fs.writeFileSync(path.join(root, relative, 'package.json'), JSON.stringify(metadata))
  }
  return { root, prepareRuntimeSources, install }
}

test('missing required transitive dependencies are reported together before staging is removed', async t => {
  const f = await fixture(t, {
    '': {}, 'node_modules/jszip': {}, 'node_modules/lie': {}, 'node_modules/immediate': {},
    'node_modules/other-platform': { optional: true }, 'node_modules/dev-tool': { dev: true },
  })
  f.install('node_modules/jszip')
  assert.throws(f.prepareRuntimeSources, error => {
    assert.match(error.message, /node_modules\/lie/)
    assert.match(error.message, /node_modules\/immediate/)
    assert.match(error.message, /npm ci --include=dev --include=optional/)
    assert.doesNotMatch(error.message, /other-platform|dev-tool/)
    return true
  })
  assert.equal(fs.readFileSync(path.join(f.root, 'target/app-runtime/previous-build'), 'utf8'), 'keep until dependencies are valid')
})

test('an incomplete installed package gives an actionable dependency error before staging', async t => {
  const f = await fixture(t, { '': {}, 'node_modules/lie': {} })
  fs.mkdirSync(path.join(f.root, 'node_modules/lie'), { recursive: true })
  assert.throws(f.prepareRuntimeSources, /node_modules\/lie[\s\S]*package\.json[\s\S]*npm ci/)
  assert.equal(fs.existsSync(path.join(f.root, 'target/app-runtime/previous-build')), true)
})

test('complete runtime dependencies and bundled children copy successfully with absent optional platforms', async t => {
  const f = await fixture(t, {
    '': {}, 'node_modules/jszip': {}, 'node_modules/lie': {}, 'node_modules/immediate': {},
    'node_modules/npm': {}, 'node_modules/npm/node_modules/child': { inBundle: true },
    'node_modules/other-platform': { optional: true }, 'node_modules/dev-tool': { dev: true },
  })
  for (const name of ['jszip', 'lie', 'immediate', 'npm', 'npm/node_modules/child']) f.install(`node_modules/${name}`)
  const { packages } = f.prepareRuntimeSources()
  assert.deepEqual(packages.map(p => p.name).sort(), ['child', 'immediate', 'jszip', 'lie', 'npm'])
  assert.equal(fs.existsSync(path.join(f.root, 'target/app-runtime/node_modules/lie/package.json')), true)
  assert.equal(fs.existsSync(path.join(f.root, 'target/app-runtime/node_modules/npm/node_modules/child/package.json')), true)
  assert.equal(fs.existsSync(path.join(f.root, 'target/app-runtime/previous-build')), false)
})
