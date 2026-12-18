import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const projectRoot=fileURLToPath(new URL('../',import.meta.url))
export const runtimeDirectory=path.join(projectRoot,'target/app-runtime')
export function runtimePackages(lock) {
  return Object.entries(lock.packages).filter(([name,entry])=>name.startsWith('node_modules/')&&!entry.dev).map(([name])=>name)
}

export function verifyRuntimeService(node, directory, env = {}) {
  const moduleUrl=pathToFileURL(path.join(projectRoot,'ai/runtime-diagnostics.mjs')).href
  const program=`const {probeRuntime}=await import(${JSON.stringify(moduleUrl)}); console.log(JSON.stringify(await probeRuntime({node:process.argv[1],directory:process.argv[2],runtimeRelative:true})))`
  const result=spawnSync(process.execPath,['--input-type=module','-e',program,node,directory],{cwd:projectRoot,
    env:{...env,SystemRoot:env.SystemRoot || process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP},
    encoding:'utf8',timeout:40000,maxBuffer:1024*1024,windowsHide:true})
  if(result.error||result.status!==0)throw new Error(`内置 Pi 服务诊断启动失败（${result.error?.code || result.status}）`)
  let reply
  try {reply=JSON.parse(result.stdout)} catch {throw new Error('内置 Pi 服务诊断输出不是有效 JSON')}
  if(reply.ok!==true)throw new Error(`内置 Pi 服务未响应设置/日志协议（退出码 ${reply.exitCode}；错误标识 ${reply.errorCode}）；不能交付仅在 stdin EOF 后响应的运行资源`)
  console.log('Bundled Pi service/settings/logs verified with stdin held open (isolated home, no API key)')
}

export function prepareRuntimeSources() {
  const lock=JSON.parse(fs.readFileSync(path.join(projectRoot,'package-lock.json'),'utf8'))
  const metadata=JSON.parse(fs.readFileSync(path.join(projectRoot,'package.json'),'utf8'))
  fs.rmSync(runtimeDirectory,{recursive:true,force:true});fs.mkdirSync(runtimeDirectory,{recursive:true})
  const copy=(source,target)=>fs.cpSync(path.join(projectRoot,source),path.join(runtimeDirectory,target || source),{recursive:true,verbatimSymlinks:true})
  for(const folder of ['ai','src']) {
    fs.mkdirSync(path.join(runtimeDirectory,folder))
    for(const file of fs.readdirSync(path.join(projectRoot,folder))) {
      if(!/\.(mjs|js|css|py)$/.test(file)||file.includes('.test.')||file.includes('test-fixtures'))continue
      if(fs.statSync(path.join(projectRoot,folder,file)).isFile())copy(`${folder}/${file}`)
    }
  }
  copy('.agents/skills');copy('examples/kitchen')
  fs.writeFileSync(path.join(runtimeDirectory,'package.json'),JSON.stringify({name:'cypress-tauri-runtime',version:metadata.version,type:'module',dependencies:metadata.dependencies},null,2))
  const packages=[]
  for(const relative of runtimePackages(lock)) {
    const source=path.join(projectRoot,relative)
    if(!fs.existsSync(source)) {if(lock.packages[relative].optional)continue;throw new Error(`缺少运行依赖：${relative}，请运行 npm ci`)}
    copy(relative)
    const pkg=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8'))
    packages.push({name:pkg.name,version:pkg.version,license:pkg.license || 'See package license files'})
  }
  fs.mkdirSync(path.join(runtimeDirectory,'bin'))
  return {metadata,packages}
}
