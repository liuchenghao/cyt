import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { projectRoot, runtimeDirectory } from './runtime-resources.mjs'
import { diagnosticEnvironment, probeRuntime } from '../ai/runtime-diagnostics.mjs'
import { runtimeEnv } from '../ai/runtime-env.mjs'

const args=process.argv.slice(2)
const source=args.length===1&&args[0]==='--source'
const custom=args.length===2&&args[0]==='--runtime'&&!args[1].startsWith('--')
if(args.length&&!source&&!custom)throw new Error('用法：npm run diagnose:ai [-- --runtime "安装目录/runtime"] 或 -- --source')
const directory=path.resolve(source?projectRoot:custom?args[1]:runtimeDirectory)
const node=source?process.execPath:path.join(directory,process.platform==='win32'?'bin/node.exe':'bin/node')
const service=path.join(directory,'ai/service.mjs')
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const report={mode:source?'source':'bundled',platform:process.platform,architecture:process.arch,
  shellOverrides:{node:Boolean(runtimeEnv('NODE')),nodeOptions:Boolean(process.env.NODE_OPTIONS),nodePath:Boolean(process.env.NODE_PATH)},
  note:'以普通资源工作目录 + runtime-relative 相对入口检查；normal/namespaced 保留为绝对入口对照',
  nodePresent:fs.existsSync(node),servicePresent:fs.existsSync(service),serviceSha256:null,matchesSource:null,nodeVersion:null,nodeSupported:null,tests:[]}
if(report.servicePresent){report.serviceSha256=hash(service);report.matchesSource=report.serviceSha256===hash(path.join(projectRoot,'ai/service.mjs'))}
if(report.nodePresent&&report.servicePresent) {
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'ttt-node-diagnostic-'))
  try {
    const result=spawnSync(node,['--version'],{env:diagnosticEnvironment(temporary),encoding:'utf8',windowsHide:true,timeout:5000,maxBuffer:16384})
    if(/^v\d{1,3}\.\d{1,3}\.\d{1,3}\s*$/.test(result.stdout || '')) {
      report.nodeVersion=result.stdout.trim()
      const [major,minor]=report.nodeVersion.slice(1).split('.').map(Number)
      report.nodeSupported=major>22||major===22&&minor>=19
    }
  } finally {fs.rmSync(temporary,{recursive:true,force:true})}
  // Test the repaired desktop launch first, before the control launches warm the file cache.
  report.tests.push({pathMode:'runtime-relative',...await probeRuntime({node,directory,runtimeRelative:true})})
  report.tests.push({pathMode:'normal',...await probeRuntime({node,directory})})
  if(process.platform==='win32')report.tests.push({pathMode:'namespaced',...await probeRuntime({node,directory,namespaced:true})})
}
report.ok=report.nodeSupported===true&&report.nodePresent&&report.servicePresent&&report.tests.some(result=>result.pathMode==='runtime-relative'&&result.ok)
console.log(JSON.stringify(report,null,2))
process.exitCode=report.ok?0:1
