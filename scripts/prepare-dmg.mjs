import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

import { runtimeDirectory, prepareRuntimeSources, verifyRuntimeService, verifyNodeFeatures } from './runtime-resources.mjs'
export { runtimeDirectory, runtimePackages } from './runtime-resources.mjs'
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex')

export function prepareDmg() {
  if(process.platform!=='darwin'||process.arch!=='arm64'||process.versions.node.split('.')[0]!=='22'||Number(process.versions.node.split('.')[1])<19)throw new Error('DMG 打包需要 Apple Silicon macOS 和 Node.js 22.19+（22.x）')
  const {metadata,packages}=prepareRuntimeSources()
  fs.copyFileSync(process.execPath,path.join(runtimeDirectory,'bin/node'))
  fs.chmodSync(path.join(runtimeDirectory,'bin/node'),0o755)
  const nodeLicense=path.join(path.dirname(process.execPath),'../LICENSE')
  if(!fs.existsSync(nodeLicense))throw new Error('Node 分发目录缺少 LICENSE，请使用官方 Node.js 22 分发包打包')
  fs.copyFileSync(nodeLicense,path.join(runtimeDirectory,'bin/NODE-LICENSE'))
  const cleanEnv={PATH:'/usr/bin:/bin',HOME:process.env.HOME}
  verifyRuntimeService(path.join(runtimeDirectory,'bin/node'),runtimeDirectory,cleanEnv)
  verifyNodeFeatures(path.join(runtimeDirectory,'bin/node'),runtimeDirectory,cleanEnv)
  const manifest={application:metadata.version,architecture:'arm64',node:process.versions.node,nodeSha256:hash(path.join(runtimeDirectory,'bin/node')),packages}
  fs.writeFileSync(path.join(runtimeDirectory,'RUNTIME-MANIFEST.json'),JSON.stringify(manifest,null,2)+'\n')
  console.log(`DMG resources prepared: ${runtimeDirectory}; ${packages.length} runtime packages, no user settings/feedback/logs included`)
}

if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url)prepareDmg()
