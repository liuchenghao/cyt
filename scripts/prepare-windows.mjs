import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { projectRoot, runtimeDirectory, prepareRuntimeSources } from './runtime-resources.mjs'

export function windowsPythonFiles(names) {
  return names.filter(name=>['Lib','DLLs','LICENSE.txt'].includes(name)||/^python(?:w|\d+)?\.(?:exe|dll)$|^vcruntime\d+(?:_\d+)?\.dll$/.test(name))
}

export function prepareWindows() {
  if(process.platform!=='win32'||process.arch!=='x64'||process.versions.node.split('.')[0]!=='22')throw new Error('Windows 安装包需要 Windows x64、Node.js 22、Python 3.11+ 和 MSVC 工具链；不能将 macOS 运行资源改名使用')
  const options={encoding:'utf8',windowsHide:true}
  const pythonInfo=JSON.parse(execFileSync('python',['-I','-c','import sys,json,struct; print(json.dumps({"root":sys.base_prefix,"version":sys.version.split()[0],"major":sys.version_info.major,"minor":sys.version_info.minor,"bits":struct.calcsize("P")*8}))'],options))
  if(pythonInfo.major!==3||pythonInfo.minor<11||pythonInfo.bits!==64)throw new Error('请安装 Windows x64 Python 3.11 或更新版本')
  const {metadata,packages}=prepareRuntimeSources()
  const node=path.join(runtimeDirectory,'bin/node.exe')
  fs.copyFileSync(process.execPath,node)
  const license=path.join(path.dirname(process.execPath),'LICENSE')
  if(!fs.existsSync(license))throw new Error('Node 分发目录缺少 LICENSE，请使用官方 Node.js 22 分发包')
  fs.copyFileSync(license,path.join(runtimeDirectory,'bin/NODE-LICENSE'))
  const python=path.join(runtimeDirectory,'python')
  fs.mkdirSync(python)
  for(const name of windowsPythonFiles(fs.readdirSync(pythonInfo.root)))fs.cpSync(path.join(pythonInfo.root,name),path.join(python,name),{recursive:true,filter:source=>!source.split(path.sep).some(part=>['site-packages','__pycache__'].includes(part))})
  if(!fs.existsSync(path.join(python,'python.exe'))||!fs.existsSync(path.join(python,'LICENSE.txt')))throw new Error('需要完整 CPython 安装（含 python.exe、DLL 和 LICENSE.txt），不支持复制虚拟环境或系统启动器')
  execFileSync('python',['-I','-m','pip','install','--no-compile','--target',path.join(python,'Lib/site-packages'),'Pillow==12.0.0'],{windowsHide:true,stdio:'inherit'})
  const cleanEnv={PATH:process.env.SystemRoot+'\\System32',SystemRoot:process.env.SystemRoot,USERPROFILE:process.env.USERPROFILE,TEMP:process.env.TEMP,PYTHONNOUSERSITE:'1',PYTHONDONTWRITEBYTECODE:'1'}
  execFileSync(path.join(python,'python.exe'),['-I','-c','import PIL,struct; assert PIL.__version__=="12.0.0"; assert struct.calcsize("P")==8; print("Bundled Windows Python/Pillow verified")'],{env:cleanEnv,windowsHide:true,stdio:'inherit'})
  execFileSync(node,['--input-type=module','-e','await import("./ai/controller.mjs"); console.log("Bundled Windows SDK/Rollup verified")'],{cwd:runtimeDirectory,env:cleanEnv,windowsHide:true,stdio:'inherit'})
  const digest=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  fs.writeFileSync(path.join(runtimeDirectory,'RUNTIME-MANIFEST.json'),JSON.stringify({application:metadata.version,platform:'win32',architecture:'x64',node:process.versions.node,python:pythonInfo.version,pillow:'12.0.0',nodeSha256:digest(node),pythonSha256:digest(path.join(python,'python.exe')),packages},null,2)+'\n')
  console.log(`Windows runtime prepared: ${runtimeDirectory}; no user settings, credentials or Python site-packages copied`)
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))prepareWindows()
