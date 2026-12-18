import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

export function classifyRuntimeError(text) {
  for(const code of ['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND','ERR_UNKNOWN_BUILTIN_MODULE','ERR_DLOPEN_FAILED','ERR_UNSUPPORTED_ESM_URL_SCHEME',
    'ERR_INVALID_FILE_URL_PATH','ERR_INVALID_URL','ERR_REQUIRE_ESM','ENOENT','EACCES','EPERM'])if(String(text).includes(code))return code
  if(/uv_pipe_open|EBADF/.test(text))return 'BAD_STDIO'
  if(String(text).includes('SyntaxError'))return 'SYNTAX_ERROR'
  if(String(text).includes('TypeError'))return 'TYPE_ERROR'
  return null
}

export function missingRuntimeModule(text) {
  const missing=/Cannot find (?:package|module) ['"]([^'"]{1,512})/.exec(text)?.[1]?.replaceAll('\\','/')
  if(!missing)return null
  const allowed=['@earendil-works/pi-coding-agent','@earendil-works/pi-ai','@earendil-works/pi-agent-core',
    '@rollup/rollup-win32-x64-msvc','@rollup/rollup-win32-arm64-msvc','@mariozechner/clipboard','rollup','yaml']
  return allowed.find(name=>missing===name||missing.includes(`/node_modules/${name}/`)) || null
}

export function diagnosticEnvironment(home) {
  return {PATH:process.platform==='win32'?path.join(process.env.SystemRoot || 'C:\\Windows','System32'):'/usr/bin:/bin',
    SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,TEMP:home,TMP:home,HOME:home,USERPROFILE:home,
    CYPRESS_TAURI_AI_HOME:path.join(home,'private'),CYPRESS_TAURI_PACKAGED:'1',PYTHONNOUSERSITE:'1',PYTHONDONTWRITEBYTECODE:'1'}
}

// Keep stdin open until settings and logs have replied; spawnSync/EOF does not test the desktop lifecycle.
export async function probeRuntime({node,directory,namespaced=false,runtimeRelative=false,timeoutMs=30000}) {
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'cypress-pi-diagnostic-'))
  const script=path.join(directory,'ai/service.mjs')
  const launchDirectory=runtimeRelative&&process.platform==='win32'?path.toNamespacedPath(directory):directory
  const entry=runtimeRelative?'ai/service.mjs':namespaced?path.toNamespacedPath(script):script
  const started=performance.now()
  let child
  try {
    return await new Promise(resolve=>{
      let buffer='',tail='',bytes=0,settings=false,logs=false,aliveWithOpenInput=false,code=null,missingModule=null,firstReplyMs=null,idleTimer
      const timeout=setTimeout(()=>{code='DIAGNOSTIC_TIMEOUT';child?.kill('SIGKILL')},timeoutMs)
      child=spawn(node,[entry],{
        cwd:launchDirectory,env:diagnosticEnvironment(temporary),windowsHide:true,stdio:['pipe','pipe','pipe']})
      child.on('error',error=>{code=error.code==='ENOENT'?'NODE_NOT_FOUND':'SPAWN_FAILED'})
      child.stdin.on('error',()=>{code ||= 'INPUT_PIPE_CLOSED'})
      child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8')
      child.stderr.on('data',data=>{tail=(tail+data).slice(-8192);code=classifyRuntimeError(tail) || code;missingModule=missingRuntimeModule(tail) || missingModule})
      child.stdout.on('data',data=>{
        bytes+=Buffer.byteLength(data)
        if(bytes>128*1024){code='DIAGNOSTIC_OUTPUT_LIMIT';child.kill('SIGKILL');return}
        buffer+=data
        let end
        while((end=buffer.indexOf('\n'))>=0) {
          const line=buffer.slice(0,end);buffer=buffer.slice(end+1)
          let reply
          try {reply=JSON.parse(line)} catch {code ||= 'INVALID_PROTOCOL';continue}
          if(firstReplyMs===null&&['diagnostic-bootstrap','diagnostic-settings','diagnostic-logs'].includes(reply.id)&&typeof reply.ok==='boolean')firstReplyMs=Math.round(performance.now()-started)
          if(reply.id==='diagnostic-settings')settings=reply.ok===true&&reply.data?.hasApiKey===false&&!Object.hasOwn(reply.data,'apiKey')
          if(reply.id==='diagnostic-logs')logs=reply.ok===true&&Array.isArray(reply.data?.operations)&&Number.isInteger(reply.data.total)
          if(['diagnostic-settings','diagnostic-logs'].includes(reply.id)&&reply.ok!==true)code=classifyRuntimeError(reply.error) || 'PROTOCOL_REQUEST_FAILED'
        }
        if(settings&&logs&&!idleTimer)idleTimer=setTimeout(()=>{
          aliveWithOpenInput=child.exitCode===null&&child.signalCode===null&&!child.stdin.destroyed
          child.stdin.end()
        },80)
      })
      child.on('close',(exitCode,signal)=>{
        clearTimeout(timeout);clearTimeout(idleTimer)
        const ok=settings&&logs&&aliveWithOpenInput&&exitCode===0&&!signal&&!code
        // Report classifications only, never stdout, stderr, settings, feedback or credentials.
        resolve({ok,stage:settings||logs?'protocol':'startup',exitCode,signal:signal || null,
          errorCode:ok?null:code || (!settings||!logs?'EXIT_WITHOUT_REPLY':!aliveWithOpenInput?'EARLY_EXIT_WITH_OPEN_INPUT':'ABNORMAL_EXIT'),
          missingModule,gotSettings:settings,gotLogs:logs,aliveWithOpenInput,
          elapsedMs:Math.round(performance.now()-started),firstReplyMs,
          cwdForm:launchDirectory.startsWith('\\\\?\\')?'namespaced':'normal',
          entryForm:child.spawnargs[1].startsWith('\\\\?\\')?'namespaced':path.isAbsolute(child.spawnargs[1])?'absolute':'relative'})
      })
      child.stdin.write([
        {id:'diagnostic-bootstrap',command:'ai_workflow_host_state',args:{busy:false}},
        {id:'diagnostic-settings',command:'ai_settings_get',args:{}},
        {id:'diagnostic-logs',command:'ai_operation_list',args:{page:1,pageSize:20}},
      ].map(request=>JSON.stringify(request)).join('\n')+'\n')
    })
  } finally {fs.rmSync(temporary,{recursive:true,force:true})}
}
