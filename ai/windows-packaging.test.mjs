import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { parse } from 'yaml'
import { windowsPythonFiles, prepareWindows } from '../scripts/prepare-windows.mjs'
import { runtimePackages } from '../scripts/runtime-resources.mjs'

const json=relative=>JSON.parse(fs.readFileSync(new URL(relative,import.meta.url),'utf8'))
test('Windows configuration selects native preparation, NSIS, ICO and current-user installation',()=>{
  const base=json('../src-tauri/tauri.conf.json'),win=json('../src-tauri/tauri.windows.conf.json'),pkg=json('../package.json')
  assert.equal(base.bundle.resources['../target/app-runtime/'],'runtime/')
  assert.match(win.build.beforeBuildCommand,/prepare:windows/)
  assert.deepEqual(win.bundle.targets,['nsis'])
  assert.deepEqual(win.bundle.icon,['icons/icon.ico'])
  assert.equal(win.bundle.windows.nsis.installMode,'currentUser')
  assert.deepEqual(win.bundle.windows.nsis.languages,['SimpChinese','English'])
  assert.equal(win.bundle.windows.webviewInstallMode.type,'embedBootstrapper')
  assert.match(pkg.scripts['build:windows'],/x86_64-pc-windows-msvc/)
  const icon=fs.readFileSync(new URL('../src-tauri/icons/icon.ico',import.meta.url))
  assert.equal(icon.readUInt16LE(0),0);assert.equal(icon.readUInt16LE(2),1);assert.ok(icon.readUInt16LE(4)>0)
})
test('Windows preparation never copies an arbitrary Python environment or macOS npm development packages',()=>{
  assert.deepEqual(windowsPythonFiles(['python.exe','pythonw.exe','python311.dll','python3.dll','vcruntime140.dll','vcruntime140_1.dll','Lib','DLLs','LICENSE.txt','Scripts','env','user-feedback','pyvenv.cfg','secret.env','python.app']),['python.exe','pythonw.exe','python311.dll','python3.dll','vcruntime140.dll','vcruntime140_1.dll','Lib','DLLs','LICENSE.txt'])
  assert.deepEqual(runtimePackages({packages:{'':{},'node_modules/sdk':{},'node_modules/test-runner':{dev:true},'local/private':{}}}),['node_modules/sdk'])
  if(process.platform!=='win32')assert.throws(prepareWindows,/Windows x64/)
})
test('Windows workflow is manual-only, never pushes or publishes, and requires relocated runtime validation',()=>{
  const workflow=fs.readFileSync(new URL('../.github/workflows/windows.yml',import.meta.url),'utf8')
  const data=parse(workflow)
  assert.deepEqual(Object.keys(data.on),['workflow_dispatch'])
  assert.deepEqual(data.permissions,{contents:'read'})
  assert.equal(data.jobs.windows['runs-on'],'windows-2022')
  assert.equal(data.jobs.windows.steps[0].with['persist-credentials'],false)
  assert.match(workflow,/workflow_dispatch:/)
  assert.match(workflow,/runs-on: windows-2022/)
  assert.match(workflow,/contents: read/)
  assert.match(workflow,/npm run test:windows/)
  assert.match(workflow,/bundle\/nsis\/\*\.exe/)
  assert.equal(/(?:^|\n)\s*(?:push|pull_request|release):|contents: write|gh-release|git push/.test(workflow),false)
})
test('WebView2 envelope preserves structured values, undefined and real JS failures without evaluating HTML',()=>{
  const source=fs.readFileSync(new URL('../src-tauri/src/webview_windows.rs',import.meta.url),'utf8')
  assert.match(source,/eval_with_callback/)
  assert.match(source,/RemoveScriptToExecuteOnDocumentCreated/)
  assert.match(source,/AddScriptToExecuteOnDocumentCreated/)
  // Use the Rust template's exact format string, replacing only its JSON-encoded expression.
  const template=source.match(/Ok\(format!\("([^\n]+)"\)\)/)?.[1]
  assert.ok(template)
  const program=JSON.parse('"'+template+'"').replaceAll('{{','{').replaceAll('}}','}')
  for(const [expression,expected] of [['({title:"页面",count:2})',{ok:true,value:{title:'页面',count:2}}],['undefined',{ok:true,value:null}],['throw new Error("denied")',{ok:false,error:'denied'}]]) {
    const javascript=program.replace('{source}',JSON.stringify(expression))
    const actual=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',`console.log(JSON.stringify(${javascript}))`],{encoding:'utf8',windowsHide:true}))
    assert.deepEqual(actual,expected)
  }
})
