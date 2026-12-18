import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { verifyRuntimeService } from '../scripts/runtime-resources.mjs'

const root=fileURLToPath(new URL('../',import.meta.url))

test('AI protocol starts through a preserved installation alias with spaces and Unicode', t=>{
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'cypress-service-start-'))
  t.after(()=>fs.rmSync(temporary,{recursive:true,force:true}))
  const alias=path.join(temporary,'安装目录 with spaces')
  fs.symlinkSync(root,alias,process.platform==='win32'?'junction':'dir')
  const result=spawnSync(process.execPath,['--preserve-symlinks-main',path.join(alias,'ai/service.mjs')],{
    cwd:temporary,env:{...process.env,CYPRESS_TAURI_AI_HOME:path.join(temporary,'private'),CYPRESS_TAURI_PACKAGED:'1'},
    input:JSON.stringify({id:'startup',command:'ai_settings_get',args:{}})+'\n'+JSON.stringify({id:'logs',command:'ai_operation_list',args:{page:1,pageSize:20}})+'\n',
    encoding:'utf8',timeout:10000,
  })
  assert.equal(result.status,0,result.stderr)
  const replies=result.stdout.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))
  assert.ok(replies.some(reply=>reply.id==='startup'&&reply.ok),'service exited without starting its protocol')
  assert.ok(replies.some(reply=>reply.id==='logs'&&reply.ok&&Array.isArray(reply.data.operations)),'logs must work without a model or API key')
  assert.equal(replies.find(reply=>reply.id==='startup').data.hasApiKey,false)
})

test('packaging checks actual settings/log responses and rejects a successful but silent process',t=>{
  verifyRuntimeService(process.execPath,root,{SystemRoot:process.env.SystemRoot})
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'cypress-silent-runtime-'))
  t.after(()=>fs.rmSync(temporary,{recursive:true,force:true}))
  fs.mkdirSync(path.join(temporary,'ai'))
  fs.writeFileSync(path.join(temporary,'ai/service.mjs'),'// A module import can succeed without starting the protocol.\n')
  assert.throws(()=>verifyRuntimeService(process.execPath,temporary),/未响应设置\/日志协议/)
})
