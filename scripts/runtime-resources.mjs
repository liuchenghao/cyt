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

export function verifyNodeFeatures(node,directory,env={}) {
  const program=`
    import assert from 'node:assert/strict';
    import {createRequire} from 'node:module';
    import {spawnSync} from 'node:child_process';
    import path from 'node:path';
    const base=process.cwd(), require=createRequire(path.join(base,'package.json'));
    const npm=path.join(path.dirname(require.resolve('npm/package.json')),'bin/npm-cli.js');
    const result=spawnSync(process.execPath,[npm,'--version'],{encoding:'utf8',env:process.env});
    assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/^10\\.9\\.4/);
    const {buildXmind,renderFlowPng}=await import('./ai/render-project-artifacts.mjs');
    const {unzipSync,zipSync,strToU8}=await import('fflate');
    const files=unzipSync(buildXmind({sheets:[{title:'登录',root:{title:'需求',children:[{title:'密码为空'}]}}]}));
    assert.ok(files['content.xml']);assert.match(Buffer.from(files['content.xml']).toString(),/密码为空/);
    const png=renderFlowPng({title:'登录流程',nodes:['密码为空 → 禁止提交']});
    assert.equal(Buffer.from(png).subarray(1,4).toString(),'PNG');
    const {parseRequirementsDocument:parse}=await import('./ai/requirements-document.mjs');
    const html=await parse({name:'需求.html',content:Buffer.from('<h1>登录</h1><p>密码不能为空</p>').toString('base64')});
    assert.match(html.text,/密码不能为空/);
    const doc=zipSync({'[Content_Types].xml':strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),'word/document.xml':strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>密码不能为空</w:t></w:r></w:p></w:body></w:document>')});
    assert.match((await parse({name:'需求.docx',content:Buffer.from(doc).toString('base64')})).text,/密码不能为空/);
    console.log('Bundled Node/npm, native PNG/XMind and DOCX/HTML workers verified without system Node or Python');
  `
  const result=spawnSync(node,['--input-type=module','-e',program],{cwd:directory,
    env:{...env,SystemRoot:env.SystemRoot || process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP},
    encoding:'utf8',timeout:40000,maxBuffer:1024*1024,windowsHide:true})
  if(result.error || result.status!==0)throw new Error(`内置 Node 文档/安装依赖验证失败：${result.error?.code || result.stderr?.slice(-2000) || result.status}`)
  console.log(result.stdout.trim())
}

export function prepareRuntimeSources() {
  const lock=JSON.parse(fs.readFileSync(path.join(projectRoot,'package-lock.json'),'utf8'))
  const metadata=JSON.parse(fs.readFileSync(path.join(projectRoot,'package.json'),'utf8'))
  // Check the entire installation before replacing a previous staging tree.
  // A partial npm install must not become a partially bundled application.
  const sources=[],missing=[]
  for(const relative of runtimePackages(lock).sort((a,b)=>a.length-b.length)) {
    const source=path.join(projectRoot,relative)
    if(!fs.existsSync(source)) {
      if(!lock.packages[relative].optional)missing.push(`${relative}（目录缺失）`)
      continue
    }
    try {
      const pkg=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8'))
      if(!pkg || typeof pkg.name!=='string' || typeof pkg.version!=='string')throw new Error('invalid metadata')
      sources.push({relative,pkg})
    } catch {
      missing.push(`${relative}（package.json 缺失、不可读或无效）`)
    }
  }
  if(missing.length)throw new Error(`运行依赖安装不完整：\n${missing.map(name=>`  - ${name}`).join('\n')}\n请在项目根目录运行 npm ci --include=dev --include=optional，成功后重新执行打包；请勿从其他系统复制 node_modules。`)
  fs.rmSync(runtimeDirectory,{recursive:true,force:true});fs.mkdirSync(runtimeDirectory,{recursive:true})
  const copy=(source,target)=>fs.cpSync(path.join(projectRoot,source),path.join(runtimeDirectory,target || source),{recursive:true,verbatimSymlinks:true})
  for(const folder of ['ai','src']) {
    fs.mkdirSync(path.join(runtimeDirectory,folder))
    for(const file of fs.readdirSync(path.join(projectRoot,folder))) {
      if(!/\.(mjs|js|css)$/.test(file)||file.includes('.test.')||file.includes('test-fixtures'))continue
      if(fs.statSync(path.join(projectRoot,folder,file)).isFile())copy(`${folder}/${file}`)
    }
  }
  copy('.agents/skills');copy('examples/kitchen')
  fs.writeFileSync(path.join(runtimeDirectory,'package.json'),JSON.stringify({name:'ttt-runtime',version:metadata.version,type:'module',dependencies:metadata.dependencies},null,2))
  const packages=[],copied=[]
  for(const {relative,pkg} of sources) {
    // npm ships bundled dependencies, including nested .bin directories. Copy its
    // tree once; copying the same nested tree again can fail on existing symlinks.
    if(!copied.some(parent=>relative.startsWith(parent+'/'))) {copy(relative);copied.push(relative)}
    packages.push({name:pkg.name,version:pkg.version,license:pkg.license || 'See package license files'})
  }
  fs.mkdirSync(path.join(runtimeDirectory,'bin'))
  return {metadata,packages}
}
