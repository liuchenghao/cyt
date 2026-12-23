import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'

const root = new URL('../',import.meta.url)
test('debug and test entrypoints exclude only packaged resources without weakening release configuration',()=>{
  const base=JSON.parse(fs.readFileSync(new URL('src-tauri/tauri.conf.json',root),'utf8'))
  const dev=JSON.parse(fs.readFileSync(new URL('src-tauri/tauri.dev.conf.json',root),'utf8'))
  assert.deepEqual(dev,{$schema:'https://schema.tauri.app/config/2',bundle:{resources:[]}})
  assert.equal(base.bundle.resources['../target/app-runtime/'],'runtime/')
  assert.equal(base.build.beforeBuildCommand,'npm run prepare:dmg && npm run build')
  const windows=JSON.parse(fs.readFileSync(new URL('src-tauri/tauri.windows.conf.json',root),'utf8'))
  assert.equal(windows.build.beforeBuildCommand,'npm run prepare:windows && npm run build')
  const pkg=JSON.parse(fs.readFileSync(new URL('package.json',root),'utf8'))
  assert.match(pkg.scripts['dev:desktop'],/tauri dev --config src-tauri\/tauri\.dev\.conf\.json/)
  assert.match(pkg.scripts['test:rust'],/rust-dev\.mjs test/)
  assert.match(pkg.scripts['check:rust'],/rust-dev\.mjs check/)
})

test('Rust development environment merges trusted overrides, preserves caller environment and cannot be used for release',async()=>{
  const { rustDevelopmentEnv }=await import('../scripts/rust-dev.mjs')
  const env={PATH:'/local/bin',TAURI_CONFIG:JSON.stringify({productName:'Custom Debug',app:{security:{csp:'custom'}},bundle:{macOS:{infoPlist:'Info.plist'},resources:{'old-runtime':'runtime'}}})}
  const original=structuredClone(env)
  const output=rustDevelopmentEnv(env)
  const config=JSON.parse(output.TAURI_CONFIG)
  assert.equal(config.productName,'Custom Debug')
  assert.equal(config.app.security.csp,'custom')
  assert.equal(config.bundle.macOS.infoPlist,'Info.plist')
  assert.deepEqual(config.bundle.resources,[])
  assert.equal(output.PATH,'/local/bin')
  assert.deepEqual(env,original)
  assert.deepEqual(JSON.parse(rustDevelopmentEnv({}).TAURI_CONFIG),{bundle:{resources:[]}})
  for(const config of ['not JSON','null','[]','{"bundle":null}','{"bundle":[]}'])assert.throws(()=>rustDevelopmentEnv({TAURI_CONFIG:config}),/TAURI_CONFIG/)
  for(const args of [['build','--release'],['build','-r'],['test','--profile','release'],['check','--profile=release'],['install']]) {
    const result=spawnSync(process.execPath,['scripts/rust-dev.mjs',...args],{cwd:new URL('../',import.meta.url),encoding:'utf8'})
    assert.notEqual(result.status,0)
    assert.match(result.stderr,/调试|release|profile/)
    assert.doesNotMatch(result.stdout,/Compiling|Checking/)
  }
})
