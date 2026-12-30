import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

export function createDmg() {
  if(process.platform!=='darwin'||process.arch!=='arm64')throw new Error('DMG 构建只支持 Apple Silicon macOS')
  const root=fileURLToPath(new URL('../',import.meta.url))
  const config=JSON.parse(fs.readFileSync(path.join(root,'src-tauri/tauri.conf.json'),'utf8'))
  const app=path.join(root,'target/release/bundle/macos',`${config.productName}.app`)
  if(!fs.existsSync(app))throw new Error('请先构建 Tauri release 应用')
  execFileSync('/usr/bin/codesign',['--verify','--deep','--strict',app],{stdio:'inherit'})
  const destination=path.join(root,'target/release/bundle/dmg',`${config.productName}_${config.version}_aarch64.dmg`)
  fs.mkdirSync(path.dirname(destination),{recursive:true})
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'ttt-dmg-'))
  try {
    execFileSync('/usr/bin/ditto',[app,path.join(temporary,path.basename(app))])
    fs.symlinkSync('/Applications',path.join(temporary,'Applications'))
    fs.writeFileSync(path.join(temporary,'安装说明.txt'),'ttt（Apple Silicon，macOS 12+）\n\n将 ttt.app 拖到 Applications 后启动。\n内置 Node、npm CLI、AI SDK、文档解析与渲染模块、Skills；请自行配置模型接口和凭据。\n此包为本地签名，未经过 Apple 公证；不保证 Gatekeeper 自动放行。\n安装版可对基线匹配的 CSS 提案应用本机样式覆盖；可选择可信源码项目，确认写入后原生重建并安装新版以使用 JS/Rust 修改。\n')
    execFileSync('/usr/bin/hdiutil',['create','-volname',config.productName,'-srcfolder',temporary,'-format','UDZO','-ov',destination],{stdio:'inherit'})
    execFileSync('/usr/bin/hdiutil',['verify',destination],{stdio:'inherit'})
    console.log(`DMG ready: ${destination}`)
  } finally {fs.rmSync(temporary,{recursive:true,force:true})}
  return destination
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))createDmg()
