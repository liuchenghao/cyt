import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { runtimeDirectory, prepareRuntimeSources, verifyRuntimeService, verifyNodeFeatures } from './runtime-resources.mjs'

export function prepareWindows() {
  if(process.platform!=='win32'||process.arch!=='x64'||process.versions.node.split('.')[0]!=='22'||Number(process.versions.node.split('.')[1])<19)throw new Error('Windows 安装包需要 Windows x64、Node.js 22.19+（22.x）和 MSVC 工具链；不能将 macOS 运行资源改名使用')
  const {metadata,packages}=prepareRuntimeSources()
  const node=path.join(runtimeDirectory,'bin/node.exe')
  fs.copyFileSync(process.execPath,node)
  const license=path.join(path.dirname(process.execPath),'LICENSE')
  if(!fs.existsSync(license))throw new Error('Node 分发目录缺少 LICENSE，请使用官方 Node.js 22 分发包')
  fs.copyFileSync(license,path.join(runtimeDirectory,'bin/NODE-LICENSE'))
  const cleanEnv={PATH:process.env.SystemRoot+'\\System32',SystemRoot:process.env.SystemRoot,USERPROFILE:process.env.USERPROFILE,TEMP:process.env.TEMP}
  verifyRuntimeService(node,runtimeDirectory,cleanEnv)
  verifyNodeFeatures(node,runtimeDirectory,cleanEnv)
  const digest=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  fs.writeFileSync(path.join(runtimeDirectory,'RUNTIME-MANIFEST.json'),JSON.stringify({application:metadata.version,platform:'win32',architecture:'x64',node:process.versions.node,nodeSha256:digest(node),packages},null,2)+'\n')
  console.log(`Windows runtime prepared: ${runtimeDirectory}; no user settings or credentials copied`)
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))prepareWindows()
