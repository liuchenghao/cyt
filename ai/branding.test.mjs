import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runtimeEnv } from './runtime-env.mjs'
import { loadSavedProject } from './saved-project-documents.mjs'
import { credentialSecrets } from './feedback-safety.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const json = relative => JSON.parse(fs.readFileSync(path.join(root, relative), 'utf8'))
const text = relative => fs.readFileSync(path.join(root, relative), 'utf8')
function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ttt-branding-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

test('ttt branding is consistent across packages, native binaries and both installers', () => {
  const pkg = json('package.json'), lock = json('package-lock.json'), config = json('src-tauri/tauri.conf.json')
  assert.equal(pkg.name, 'ttt')
  assert.equal(lock.name, 'ttt')
  assert.equal(lock.packages[''].name, 'ttt')
  assert.equal(config.productName, 'ttt')
  assert.equal(config.identifier, 'local.ttt')
  assert.equal(config.app.windows[0].title, 'ttt')
  assert.equal(config.version, pkg.version)
  assert.deepEqual(config.bundle.icon, ['icons/icon.icns', 'icons/icon.png'])
  assert.match(text('src-tauri/Cargo.toml'), /\[package\]\nname = "ttt"/)
  assert.match(text('src-tauri/Cargo.toml'), /\[lib\]\nname = "ttt"/)
  assert.match(text('core/Cargo.toml'), /name = "ttt-core"/)
  assert.match(text('scripts/verify-windows.mjs'), /release\/ttt\.exe/)
  assert.match(text('scripts/verify-dmg.mjs'), /Contents\/MacOS\/ttt/)
  assert.match(text('.github/workflows/windows.yml'), /name: ttt-windows-x64/)
})

test('native and frontend icons use the approved brass artwork, not the original placeholder', () => {
  const png = fs.readFileSync(path.join(root, 'src-tauri/icons/icon.png'))
  assert.deepEqual(png, fs.readFileSync(path.join(root, 'design/ttt-mechanical/TTT-heavy-brass-circuits.png')))
  assert.equal(png.readUInt32BE(16), 1024)
  assert.equal(png.readUInt32BE(20), 1024)
  const ico = fs.readFileSync(path.join(root, 'src-tauri/icons/icon.ico'))
  assert.equal(ico.readUInt16LE(0), 0)
  assert.equal(ico.readUInt16LE(2), 1)
  assert.ok(ico.readUInt16LE(4) > 1)
  const icns = fs.readFileSync(path.join(root, 'src-tauri/icons/icon.icns'))
  assert.equal(icns.subarray(0, 4).toString(), 'icns')
  assert.equal(icns.readUInt32BE(4), icns.length)
  const mark = fs.readFileSync(path.join(root, 'src/assets/ttt-icon.png'))
  assert.equal(mark.readUInt32BE(16), 128)
  assert.equal(mark.readUInt32BE(20), 128)
  assert.match(text('index.html'), /<title>ttt<\/title>/)
  assert.match(text('index.html'), /rel="icon".*ttt-icon\.png/)
})

test('ttt runtime overrides win, legacy overrides still work and both credential namespaces are redacted', () => {
  const keys = ['TTT_AI_API_KEY', 'CYPRESS_TAURI_AI_API_KEY']
  const previous = keys.map(key => process.env[key])
  try {
    process.env.CYPRESS_TAURI_AI_API_KEY = 'legacy-private-key'
    delete process.env.TTT_AI_API_KEY
    assert.equal(runtimeEnv('AI_API_KEY'), 'legacy-private-key')
    process.env.TTT_AI_API_KEY = 'ttt-private-key'
    assert.equal(runtimeEnv('AI_API_KEY'), 'ttt-private-key')
    const secrets = credentialSecrets({})
    assert.ok(secrets.includes('ttt-private-key'))
    assert.ok(secrets.includes('legacy-private-key'))
  } finally {
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key]
      else process.env[key] = previous[index]
    })
  }
})

test('fresh homes use .ttt and existing users keep their legacy settings without overwriting them', t => {
  const home = temporary(t)
  const settingsUrl = new URL('./settings.mjs', import.meta.url).href
  const program = `const {aiHome,defaultSettings,SettingsStore}=await import(${JSON.stringify(settingsUrl)});console.log(JSON.stringify({home:aiHome(),projects:defaultSettings.projectsDirectory,model:new SettingsStore().read().model}))`
  const probe = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd: root, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, TTT_AI_HOME: '', CYPRESS_TAURI_AI_HOME: '' },
  }))
  assert.deepEqual(probe(), {home:path.join(home,'.ttt/ai'),projects:path.join(home,'.ttt/projects'),model:''})
  const legacy = path.join(home,'.cypress-tauri/ai')
  fs.mkdirSync(legacy, {recursive:true})
  fs.writeFileSync(path.join(legacy,'settings.json'), JSON.stringify({model:'saved-model'}))
  assert.deepEqual(probe(), {home:legacy,projects:path.join(home,'.cypress-tauri/projects'),model:'saved-model'})
  fs.mkdirSync(path.join(home,'.ttt/examples'), {recursive:true})
  assert.equal(probe().home, legacy, 'installing a new example must not hide existing AI settings')
  fs.mkdirSync(path.join(home,'.ttt/ai'), {recursive:true})
  assert.equal(probe().home, path.join(home,'.ttt/ai'))
  assert.equal(JSON.parse(fs.readFileSync(path.join(legacy,'settings.json'),'utf8')).model, 'saved-model')
})

test('new and legacy generated manifests remain readable, while a symlink cannot bypass the new manifest guard', t => {
  const directory = temporary(t), spec = 'cypress/e2e/home.cy.js'
  fs.mkdirSync(path.join(directory,'cypress/e2e'), {recursive:true})
  fs.writeFileSync(path.join(directory,spec), "it('title',()=>{cy.visit('/')})")
  fs.writeFileSync(path.join(directory,'cypress.config.js'), 'export default {e2e:{supportFile:false}}')
  const current = path.join(directory,'.ttt-project.json'), legacy = path.join(directory,'.cypress-tauri-project.json')
  const manifest = {type:'ttt-generated-project',projectName:'saved batch',files:[spec]}
  fs.writeFileSync(current, JSON.stringify(manifest))
  assert.equal(loadSavedProject(directory).projectName, 'saved batch')
  fs.unlinkSync(current)
  fs.writeFileSync(legacy, JSON.stringify({...manifest,type:'cypress-tauri-generated-project'}))
  assert.equal(loadSavedProject(directory).files[0].path, spec)
  fs.symlinkSync(legacy, current)
  assert.throws(() => loadSavedProject(directory), /批次信息文件无效/)
})
