import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { ensureBuildDependencies } from '../scripts/ensure-build-dependencies.mjs'

const require = createRequire(import.meta.url)
const npmCli = path.join(path.dirname(require.resolve('npm/package.json')), 'bin/npm-cli.js')
const npmArgs = ['--offline', '--ignore-scripts', '--no-audit', '--no-fund']
function npm(root, args) {
  const result = spawnSync(process.execPath, [npmCli, ...args, ...npmArgs], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000,
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttt-build-deps-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'dependency'))
  fs.writeFileSync(path.join(root, 'dependency/package.json'), JSON.stringify({ name: 'fixture-doc-parser', version: '1.0.0', main: 'index.js' }))
  fs.writeFileSync(path.join(root, 'dependency/index.js'), 'module.exports = "document parser ready"')
  npm(root, ['pack', './dependency', '--pack-destination', root])
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'fixture-desktop', version: '1.0.0', private: true,
    dependencies: { 'fixture-doc-parser': 'file:fixture-doc-parser-1.0.0.tgz' },
  }))
  npm(root, ['install', '--package-lock-only'])
  return { root, lock: fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8') }
}

test('build entry restores missing dependencies using the lockfile before packaging and then skips reinstall', async t => {
  const f = fixture(t)
  const messages = []
  assert.equal(fs.existsSync(path.join(f.root, 'node_modules/fixture-doc-parser')), false)
  const result = ensureBuildDependencies({ root: f.root, npmCli, installFlags: npmArgs, log: s => messages.push(s) })
  assert.equal(result.installed, true)
  const requireFromProject = createRequire(path.join(f.root, 'package.json'))
  assert.equal(requireFromProject('fixture-doc-parser'), 'document parser ready')
  assert.equal(fs.readFileSync(path.join(f.root, 'package-lock.json'), 'utf8'), f.lock)
  assert.ok(messages.some(s => s.includes('fixture-doc-parser')))
  const repeated = ensureBuildDependencies({ root: f.root, run: () => { throw new Error('must not reinstall') }, log: () => {} })
  assert.equal(repeated.installed, false)
})

test('outdated packages trigger synchronization and a failed npm install prevents the build', t => {
  const f = fixture(t)
  fs.mkdirSync(path.join(f.root, 'node_modules/fixture-doc-parser'), { recursive: true })
  fs.writeFileSync(path.join(f.root, 'node_modules/fixture-doc-parser/package.json'), JSON.stringify({ name: 'fixture-doc-parser', version: '0.9.0' }))
  let calls = 0
  assert.throws(() => ensureBuildDependencies({ root: f.root, npmCli, log: () => {}, run: (node, args, options) => {
    calls++
    assert.equal(node, process.execPath)
    assert.deepEqual(args, [npmCli, 'ci', '--include=dev', '--include=optional', '--install-strategy=hoisted'])
    assert.equal(options.cwd, f.root)
    assert.equal(options.shell, undefined, 'Windows runs npm through Node without cmd quoting')
    return { status: 1 }
  } }), /npm ci.*失败/)
  assert.equal(calls, 1)
})

test('a successful npm exit with still-missing dependencies does not continue or retry indefinitely', t => {
  const f = fixture(t)
  let calls = 0
  assert.throws(() => ensureBuildDependencies({ root: f.root, npmCli, log: () => {}, run: () => {
    calls++
    return { status: 0 }
  } }), /依赖.*仍不完整/)
  assert.equal(calls, 1)
})

test('Windows npm build runs synchronization before launching Tauri', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.match(pkg.scripts['build:windows'], /^node scripts\/ensure-build-dependencies\.mjs && tauri build /)
})

test('mismatched dependency declarations stop before installation without rewriting the lockfile', t => {
  const f = fixture(t)
  const metadataPath = path.join(f.root, 'package.json')
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'))
  metadata.dependencies['fixture-doc-parser'] = '2.0.0'
  fs.writeFileSync(metadataPath, JSON.stringify(metadata))
  assert.throws(() => ensureBuildDependencies({ root: f.root, log: () => {}, run: () => {
    assert.fail('must not install with mismatched declarations')
  } }), /package.json 与 package-lock.json 不一致/)
  assert.equal(fs.readFileSync(path.join(f.root, 'package-lock.json'), 'utf8'), f.lock)
})

test('missing development tools trigger repair while absent optional packages do not', t => {
  const f = fixture(t)
  ensureBuildDependencies({ root: f.root, npmCli, installFlags: npmArgs, log: () => {} })
  const lockPath = path.join(f.root, 'package-lock.json')
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
  lock.packages['node_modules/other-platform-native'] = { version: '1.0.0', optional: true }
  fs.writeFileSync(lockPath, JSON.stringify(lock))
  const run = () => assert.fail('must not install absent optional platform packages')
  assert.equal(ensureBuildDependencies({ root: f.root, run, log: () => {} }).installed, false)
  lock.packages['node_modules/fixture-build-tool'] = { version: '1.0.0', dev: true }
  fs.writeFileSync(lockPath, JSON.stringify(lock))
  let calls = 0
  assert.throws(() => ensureBuildDependencies({ root: f.root, npmCli, log: () => {}, run: () => {
    calls++
    return { status: 1 }
  } }), /npm ci.*失败/)
  assert.equal(calls, 1)
})
