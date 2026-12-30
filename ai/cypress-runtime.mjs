import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import semver from 'semver'
import { runtimeEnv } from './runtime-env.mjs'
import { redactReportText } from './report-format.mjs'

const require = createRequire(import.meta.url)
const fallbackVersion = '16.3.0'
const installs = new Map()
const runtimeHome = () => path.resolve(runtimeEnv('CYPRESS_HOME') || path.join(os.homedir(),'.ttt','cypress'))

function desiredVersion(project) {
  let pkg
  try {pkg=JSON.parse(fs.readFileSync(path.join(project,'package.json'),'utf8'))} catch {return fallbackVersion}
  const value=pkg.devDependencies?.cypress || pkg.dependencies?.cypress || fallbackVersion
  // Install only published semver versions/ranges, never arbitrary URLs or local package scripts.
  if (typeof value !== 'string' || value.length > 100 || !semver.validRange(value)) throw new Error('项目 Cypress 版本不是受支持的版本范围，请先在项目内安装该依赖')
  return value
}
const managedDirectory = (project) => path.join(runtimeHome(),'packages',createHash('sha256').update(desiredVersion(project)).digest('hex').slice(0,20))

export function findCypress(project) {
  project=fs.realpathSync.native(project)
  const fromProject=createRequire(path.join(project,'package.json')), explicit=process.env.TTT_CYPRESS_MODULE
  const candidates=[]
  if (explicit) candidates.push(path.resolve(project,explicit,'package.json'))
  else {
    try {candidates.push(fromProject.resolve('cypress/package.json'))} catch {}
    candidates.push(path.join(managedDirectory(project),'node_modules/cypress/package.json'))
    const roots=[path.resolve(path.dirname(process.execPath),'../lib/node_modules')]
    if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA,'npm/node_modules'))
    for (const bin of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      roots.push(path.join(bin,'node_modules'),path.resolve(bin,'../lib/node_modules'))
      try {roots.push(path.dirname(path.dirname(path.dirname(fs.realpathSync(path.join(bin,'cypress'))))))} catch {}
    }
    for(const root of roots) candidates.push(path.join(root,'cypress/package.json'))
  }
  for (const candidate of candidates) {
    try {
      const manifest=fs.realpathSync.native(candidate), pkg=JSON.parse(fs.readFileSync(manifest,'utf8'))
      if (pkg.name === 'cypress' && semver.valid(pkg.version) && (explicit || semver.satisfies(pkg.version,desiredVersion(project)))) return {folder:path.dirname(manifest),version:pkg.version,bin:typeof pkg.bin==='string'?pkg.bin:pkg.bin?.cypress}
    } catch {}
  }
  return null
}

export function binaryPath(version, project = process.cwd()) {
  if (process.env.CYPRESS_RUN_BINARY) return path.resolve(project,process.env.CYPRESS_RUN_BINARY)
  let cache=process.env.CYPRESS_CACHE_FOLDER
  if (!cache) cache=process.platform==='darwin' ? path.join(os.homedir(),'Library/Caches/Cypress')
    : process.platform==='win32' ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(),'AppData/Local'),'Cypress/Cache')
    : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(),'.cache'),'Cypress')
  cache=cache.replace(/^~(?=[/\\]|$)/,os.homedir()).replace(/^"(.*)"$/,'$1')
  return path.resolve(project,cache,version,process.platform==='darwin'?'Cypress.app/Contents/MacOS/Cypress':process.platform==='win32'?'Cypress/Cypress.exe':'Cypress/Cypress')
}

export function cypressStatus(project) {
  if (typeof project !== 'string' || !path.isAbsolute(project) || !fs.statSync(project).isDirectory()) throw new Error('请选择有效的项目目录')
  const installed=findCypress(project), binary=installed ? binaryPath(installed.version,project) : null
  const ready=Boolean(binary && fs.statSync(binary,{throwIfNoEntry:false})?.isFile())
  return {ready,code:!installed?'CYPRESS_PACKAGE_MISSING':!ready?'CYPRESS_BINARY_MISSING':'READY',
    version:installed?.version || desiredVersion(project),node:process.execPath,
    message:ready?`Cypress ${installed.version} 已安装` : !installed
      ? 'Cypress npm 包未安装。点击「安装 Cypress」，使用软件自带 Node 下载所需依赖和桌面运行组件。'
      : `Cypress ${installed.version} 桌面运行组件缺失。点击「安装 Cypress」下载对应组件。`,
    folder:installed?.folder || null,binary}
}

export function nodeEnvironment() {
  const env={...process.env,PATH:[path.dirname(process.execPath),process.env.PATH].filter(Boolean).join(path.delimiter),npm_node_execpath:process.execPath}
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

export function nodeArguments(entry,args) {
  // Windows native realpath returns namespace paths. Load the exact file from a
  // small Node bootstrap so it is not interpreted as a CLI main-entry path.
  // process.argv stays [node, entry, ...args], as expected by npm and Cypress.
  return entry.startsWith('\\\\?\\')
    ? ['--eval','require(require("node:fs").realpathSync.native(process.argv[1]))',entry,...args]
    : [entry,...args]
}

export function runNode(entry,args,{cwd,env=nodeEnvironment(),onProgress=()=>{},timeout=15*60*1000}={}) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,nodeArguments(entry,args),{cwd,env,windowsHide:true,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe']})
    let tail='', timedOut=false
    const capture=chunk=>{const text=redactReportText(chunk.toString());tail=(tail+text).slice(-6000);onProgress(text)}
    child.stdout.on('data',capture);child.stderr.on('data',capture)
    const timer=setTimeout(()=>{
      timedOut=true
      if(process.platform==='win32' && child.pid && process.env.SystemRoot) {
        const killer=spawn(path.join(process.env.SystemRoot,'System32/taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'})
        killer.once('error',()=>child.kill('SIGKILL'))
        killer.once('exit',code=>{if(code!==0)child.kill('SIGKILL')})
      } else {
        try {process.kill(-child.pid,'SIGKILL')} catch {child.kill('SIGKILL')}
      }
    },timeout)
    child.once('error',error=>{clearTimeout(timer);reject(new Error(`无法启动内置 Node：${error.code}`))})
    child.once('close',code=>{clearTimeout(timer);code===0&&!timedOut?resolve():reject(new Error(timedOut?'Cypress 安装超时，请检查网络后重试':`Cypress 安装失败（退出码 ${code}）：${tail.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g,'$1<REDACTED>@')}`))})
  })
}

export async function installCypress(project,{onProgress=()=>{},execute=runNode}={}) {
  const status=cypressStatus(project)
  if (status.ready) return status
  const key=status.folder || managedDirectory(project)
  if(installs.has(key)) throw new Error('此项目的 Cypress 正在安装，请等待完成')
  installs.set(key,true)
  try {
    let installed=findCypress(project)
    if (!installed) {
      if(process.env.TTT_CYPRESS_MODULE) throw new Error('TTT_CYPRESS_MODULE 指向的包无效，请修正此诊断配置后重试')
      const directory=managedDirectory(project)
      fs.mkdirSync(directory,{recursive:true,mode:0o700})
      const npm=path.join(path.dirname(require.resolve('npm/package.json')),'bin/npm-cli.js')
      onProgress(`使用软件 Node ${process.versions.node} 安装 Cypress ${status.version}，请等待下载完成…`)
      await execute(npm,['install','--prefix',directory,'--ignore-scripts','--no-audit','--no-fund','--package-lock=false',`cypress@${status.version}`],{cwd:directory,env:nodeEnvironment(),onProgress})
      installed=findCypress(project)
      if(!installed) throw new Error('Cypress npm 包安装后未找到，请重试')
    }
    const cli=installed.bin && path.resolve(installed.folder,installed.bin)
    if(!cli || !cli.startsWith(installed.folder+path.sep) || !fs.existsSync(cli)) throw new Error('Cypress 包缺少有效的安装入口，请重新安装该项目依赖')
    onProgress(`正在下载 Cypress ${installed.version} 桌面运行组件…`)
    const env=nodeEnvironment()
    if(env.CYPRESS_CACHE_FOLDER) env.CYPRESS_CACHE_FOLDER=path.resolve(project,env.CYPRESS_CACHE_FOLDER.replace(/^~(?=[/\\]|$)/,os.homedir()).replace(/^"(.*)"$/,'$1'))
    // A stale skip flag must not silently make an explicit installation a no-op.
    delete env.CYPRESS_INSTALL_BINARY
    await execute(cli,['install'],{cwd:project,env,onProgress})
    onProgress('正在验证 Cypress 运行组件…')
    await execute(cli,['verify'],{cwd:project,env,onProgress})
    const final=cypressStatus(project)
    if(!final.ready) throw new Error(final.message)
    return final
  } finally {installs.delete(key)}
}
