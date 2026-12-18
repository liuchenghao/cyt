import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { classifyRuntimeError, missingRuntimeModule, probeRuntime } from './runtime-diagnostics.mjs'
import { verifyRuntimeService } from '../scripts/runtime-resources.mjs'

const root=fileURLToPath(new URL('../',import.meta.url))
function temporaryService(t,source) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pi-diagnostic-test-'))
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}))
  fs.mkdirSync(path.join(directory,'ai'))
  fs.writeFileSync(path.join(directory,'ai/service.mjs'),source)
  return directory
}

test('held-open probe gets settings/logs, remains alive before EOF and never returns private output',async()=>{
  const result=await probeRuntime({node:process.execPath,directory:root})
  assert.equal(result.ok,true,JSON.stringify(result))
  assert.equal(result.aliveWithOpenInput,true)
  assert.equal(result.exitCode,0)
  assert.equal(Object.hasOwn(result,'stdout'),false)
  assert.equal(Object.hasOwn(result,'stderr'),false)
})

test('runtime-relative launch uses the desktop entry form from an installation alias',async t=>{
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'pi-relative-entry-'))
  t.after(()=>fs.rmSync(temporary,{recursive:true,force:true}))
  const alias=path.join(temporary,'安装目录 with spaces')
  fs.symlinkSync(root,alias,process.platform==='win32'?'junction':'dir')
  const result=await probeRuntime({node:process.execPath,directory:alias,runtimeRelative:true})
  assert.equal(result.entryForm,'relative','the actual spawn arguments must avoid an absolute namespaced entry')
  assert.equal(result.ok,true,JSON.stringify(result))
  assert.equal(result.aliveWithOpenInput,true)
  assert.equal(result.cwdForm,'normal','the preparation/desktop launch must keep the ordinary resource directory as cwd')
  assert.ok(Number.isInteger(result.firstReplyMs)&&result.firstReplyMs>=0&&result.firstReplyMs<=result.elapsedMs)
})

test('startup failure reports exit code and allowlisted stderr category, not the payload',async t=>{
  const directory=temporaryService(t,"process.stderr.write('ERR_MODULE_NOT_FOUND: __TEST_SOURCE_MARKER__',()=>process.exit(23))\n")
  const result=await probeRuntime({node:process.execPath,directory})
  assert.equal(result.ok,false)
  assert.equal(result.exitCode,23)
  assert.equal(result.errorCode,'ERR_MODULE_NOT_FOUND')
  assert.equal(JSON.stringify(result).includes('__TEST_SOURCE_MARKER__'),false)
  assert.equal(classifyRuntimeError('__TEST_SOURCE_MARKER__'),null)
  assert.equal(classifyRuntimeError('ENOENT __TEST_SOURCE_MARKER__'),'ENOENT')
  assert.equal(missingRuntimeModule("Cannot find package '@rollup/rollup-win32-x64-msvc' imported from __TEST_SOURCE_MARKER__"),'@rollup/rollup-win32-x64-msvc')
  assert.equal(missingRuntimeModule("Cannot find package '__TEST_SOURCE_MARKER__'"),null)
  const early=temporaryService(t,`import {createInterface} from 'node:readline';let count=0;createInterface({input:process.stdin}).on('line',line=>{const {id}=JSON.parse(line);if(!['diagnostic-settings','diagnostic-logs'].includes(id))return;const data=id==='diagnostic-settings'?{hasApiKey:false}:{operations:[],total:0};process.stdout.write(JSON.stringify({id,ok:true,data})+'\\n',()=>{if(++count===2)process.exit(0)})})`)
  const closed=await probeRuntime({node:process.execPath,directory:early})
  assert.equal(closed.gotSettings&&closed.gotLogs,true)
  assert.equal(closed.exitCode,0)
  assert.equal(closed.errorCode,'EARLY_EXIT_WITH_OPEN_INPUT')
})

test('preparation rejects EOF-only services even if exit 0 and both one-shot replies look valid',t=>{
  const directory=temporaryService(t,`let input='';setTimeout(()=>process.exit(0),250);process.stdin.on('data',chunk=>input+=chunk);process.stdin.on('end',()=>{const replies=input.trim().split('\\n').map(line=>{const request=JSON.parse(line);return {id:request.id,ok:true,data:request.command==='ai_operation_list'?{operations:[],total:0}:{hasApiKey:false}}});process.stdout.write(replies.map(reply=>JSON.stringify(reply)).join('\\n')+'\\n',()=>process.exit(0))})`)
  assert.throws(()=>verifyRuntimeService(process.execPath,directory),/未响应设置\/日志协议/)
})

test('diagnostic success follows the real desktop launch but retains failing absolute-path controls',
  {skip:process.platform==='win32'},t=>{
    const directory=temporaryService(t,'// Runtime identity fixture; only the executable wrapper handles requests.\n')
    fs.mkdirSync(path.join(directory,'bin'))
    fs.writeFileSync(path.join(directory,'bin/node'),`#!${process.execPath}
if(process.argv[2]==='--version')console.log('v22.20.0');
else if(process.argv[2]!=='ai/service.mjs')process.exitCode=1;
else require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const request=JSON.parse(line);const data=request.command==='ai_operation_list'?{operations:[],total:0}:{hasApiKey:false};
  process.stdout.write(JSON.stringify({id:request.id,ok:true,data})+'\\n');
});
`,{mode:0o700})
    const result=spawnSync(process.execPath,['scripts/diagnose-ai.mjs','--runtime',directory],{cwd:root,encoding:'utf8',timeout:15000})
    assert.equal(result.status,0,result.stderr)
    const report=JSON.parse(result.stdout)
    assert.equal(report.tests[0].pathMode,'runtime-relative')
    assert.equal(report.tests[0].ok,true)
    assert.equal(report.tests.find(item=>item.pathMode==='normal').ok,false,'the incompatible control must remain visible')
    assert.equal(report.ok,true,'a failure of the old entry form is not a failure of the repaired desktop launch')
  })

test('standalone diagnosis produces a shareable JSON report without settings or credentials',()=>{
  const result=spawnSync(process.execPath,['scripts/diagnose-ai.mjs','--source'],{cwd:root,encoding:'utf8',timeout:100000})
  assert.equal(result.status,0,result.stderr)
  const report=JSON.parse(result.stdout)
  assert.equal(report.ok,true)
  assert.equal(report.matchesSource,true)
  assert.equal(report.mode,'source')
  assert.equal(report.tests[0].pathMode,'runtime-relative','test the repaired host mode before warming the file cache')
  assert.equal(report.tests[0].entryForm,'relative')
  assert.equal(report.tests[0].ok,true)
  assert.match(report.nodeVersion,/^v\d+\.\d+\.\d+$/)
  assert.equal(Object.hasOwn(report,'settings'),false)
})
