import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const root=fileURLToPath(new URL('../',import.meta.url))
export const runtimeDirectory=path.join(root,'target/dmg-runtime')
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex')

export function runtimePackages(lock) {
  return Object.entries(lock.packages).filter(([name,entry])=>name.startsWith('node_modules/')&&!entry.dev)
    .map(([name])=>name)
}

export function prepareDmg() {
  if(process.platform!=='darwin'||process.arch!=='arm64'||process.versions.node.split('.')[0]!=='22')throw new Error('DMG 打包需要 Apple Silicon macOS 和 Node.js 22')
  const lock=JSON.parse(fs.readFileSync(path.join(root,'package-lock.json'),'utf8'))
  const metadata=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'))
  fs.rmSync(runtimeDirectory,{recursive:true,force:true});fs.mkdirSync(runtimeDirectory,{recursive:true})
  const copy=(source,target)=>fs.cpSync(path.join(root,source),path.join(runtimeDirectory,target || source),{recursive:true,verbatimSymlinks:true})
  for(const folder of ['ai','src']) {
    fs.mkdirSync(path.join(runtimeDirectory,folder))
    for(const file of fs.readdirSync(path.join(root,folder))) {
      if(!/\.(mjs|js|css|py)$/.test(file)||file.includes('.test.')||file.includes('test-fixtures'))continue
      if(fs.statSync(path.join(root,folder,file)).isFile())copy(`${folder}/${file}`)
    }
  }
  copy('.agents/skills');copy('examples/kitchen')
  fs.writeFileSync(path.join(runtimeDirectory,'package.json'),JSON.stringify({name:'cypress-tauri-runtime',version:metadata.version,type:'module',dependencies:metadata.dependencies},null,2))
  const packages=[]
  for(const relative of runtimePackages(lock)) {
    const source=path.join(root,relative)
    if(!fs.existsSync(source)) { if(lock.packages[relative].optional)continue;throw new Error(`缺少运行依赖：${relative}，请运行 npm ci`) }
    copy(relative)
    const pkg=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8'))
    packages.push({name:pkg.name,version:pkg.version,license:pkg.license || 'See package license files'})
  }
  fs.mkdirSync(path.join(runtimeDirectory,'bin'))
  fs.copyFileSync(process.execPath,path.join(runtimeDirectory,'bin/node'))
  fs.chmodSync(path.join(runtimeDirectory,'bin/node'),0o755)
  const nodeLicense=path.join(path.dirname(process.execPath),'../LICENSE')
  if(!fs.existsSync(nodeLicense))throw new Error('Node 分发目录缺少 LICENSE，请使用官方 Node.js 22 分发包打包')
  fs.copyFileSync(nodeLicense,path.join(runtimeDirectory,'bin/NODE-LICENSE'))
  let python
  try {python=execFileSync('uv',['python','find','3.11.13','--managed-python'],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()}
  catch {
    const cache=path.join(root,'target/dmg-python-cache')
    execFileSync('uv',['python','install','3.11.13','--install-dir',cache,'--no-config'],{stdio:'inherit'})
    python=path.join(cache,'cpython-3.11.13-macos-aarch64-none/bin/python3.11')
  }
  const pythonRoot=path.dirname(path.dirname(fs.realpathSync(python)))
  fs.cpSync(pythonRoot,path.join(runtimeDirectory,'python'),{recursive:true,verbatimSymlinks:true,filter:source=>!source.split(path.sep).includes('__pycache__')})
  python=path.join(runtimeDirectory,'python/bin/python3')
  execFileSync('uv',['pip','install','--python',python,'--target',path.join(runtimeDirectory,'python/lib/python3.11/site-packages'),'Pillow==12.0.0','--no-config'],{stdio:'inherit'})
  const cleanEnv={PATH:'/usr/bin:/bin',HOME:process.env.HOME,PYTHONNOUSERSITE:'1',PYTHONDONTWRITEBYTECODE:'1'}
  execFileSync(python,['-c','import sys, platform, PIL; assert sys.version_info[:3]==(3,11,13); assert platform.machine()=="arm64"; assert PIL.__version__=="12.0.0"; print("Bundled Python/Pillow verified")'],{env:cleanEnv,stdio:'inherit'})
  execFileSync(path.join(runtimeDirectory,'bin/node'),['--input-type=module','-e','await import("./ai/controller.mjs"); console.log("Bundled SDK and Rollup imports verified")'],{cwd:runtimeDirectory,env:cleanEnv,stdio:'inherit'})
  const manifest={application:metadata.version,architecture:'arm64',node:process.versions.node,python:'3.11.13',pillow:'12.0.0',nodeSha256:hash(path.join(runtimeDirectory,'bin/node')),pythonSha256:hash(fs.realpathSync(python)),packages}
  fs.writeFileSync(path.join(runtimeDirectory,'RUNTIME-MANIFEST.json'),JSON.stringify(manifest,null,2)+'\n')
  execFileSync(process.execPath,[path.join(root,'node_modules/@tauri-apps/cli/tauri.js'),'icon',path.join(root,'src-tauri/icons/icon.png'),'--output',path.join(root,'target/dmg-icons')],{cwd:root,stdio:'inherit'})
  console.log(`DMG resources prepared: ${runtimeDirectory}; ${packages.length} runtime packages, no user settings/feedback/logs included`)
}

if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url)prepareDmg()
