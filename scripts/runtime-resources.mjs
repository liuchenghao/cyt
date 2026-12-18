import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const projectRoot=fileURLToPath(new URL('../',import.meta.url))
export const runtimeDirectory=path.join(projectRoot,'target/app-runtime')
export function runtimePackages(lock) {
  return Object.entries(lock.packages).filter(([name,entry])=>name.startsWith('node_modules/')&&!entry.dev).map(([name])=>name)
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
