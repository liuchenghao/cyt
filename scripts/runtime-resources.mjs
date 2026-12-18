import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const projectRoot=fileURLToPath(new URL('../',import.meta.url))
export const runtimeDirectory=path.join(projectRoot,'target/app-runtime')
export function runtimePackages(lock) {
  return Object.entries(lock.packages).filter(([name,entry])=>name.startsWith('node_modules/')&&!entry.dev).map(([name])=>name)
}

export function verifyRuntimeService(node, directory, env = {}) {
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'cypress-runtime-check-'))
  try {
    const requests=[{id:'runtime-settings',command:'ai_settings_get',args:{}},{id:'runtime-logs',command:'ai_operation_list',args:{page:1,pageSize:20}}]
    const result=spawnSync(node,[path.join(directory,'ai/service.mjs')],{cwd:directory,
      env:{...env,HOME:temporary,USERPROFILE:temporary,CYPRESS_TAURI_AI_HOME:path.join(temporary,'private'),CYPRESS_TAURI_PACKAGED:'1'},
      input:requests.map(request=>JSON.stringify(request)).join('\n')+'\n',encoding:'utf8',timeout:15000,maxBuffer:1024*1024,windowsHide:true})
    if(result.error||result.status!==0)throw new Error(`内置 Pi 服务启动失败（${result.error?.code || result.status}）；请检查平台匹配的 Node 和运行依赖`)
    let replies
    try {replies=result.stdout.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))}
    catch {throw new Error('内置 Pi 服务输出不是有效 JSON Lines')}
    const settings=replies.find(reply=>reply.id==='runtime-settings'&&reply.ok)
    const logs=replies.find(reply=>reply.id==='runtime-logs'&&reply.ok)
    if(!settings||settings.data?.hasApiKey!==false||Object.hasOwn(settings.data,'apiKey')||!logs||!Array.isArray(logs.data?.operations)||!Number.isInteger(logs.data.total))throw new Error('内置 Pi 服务未响应设置/日志协议；不能仅凭模块导入成功交付安装包')
    console.log('Bundled Pi service/settings/logs verified (isolated home, no API key)')
  } finally {fs.rmSync(temporary,{recursive:true,force:true})}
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
