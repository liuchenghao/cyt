import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawn } from 'node:child_process'

const root=fileURLToPath(new URL('../',import.meta.url))
const config=JSON.parse(fs.readFileSync(path.join(root,'src-tauri/tauri.conf.json'),'utf8'))
const dmg=path.join(root,'target/release/bundle/dmg',`${config.productName}_${config.version}_aarch64.dmg`)
const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'ttt-dmg-verify-'))
const mount=path.join(temporary,'mount')
let mounted=false
try {
  fs.mkdirSync(mount)
  execFileSync('/usr/bin/hdiutil',['attach','-readonly','-nobrowse','-mountpoint',mount,dmg],{stdio:'inherit'})
  mounted=true
  const app=path.join(temporary,'Relocated ttt.app')
  execFileSync('/usr/bin/ditto',[path.join(mount,`${config.productName}.app`),app])
  execFileSync('/usr/bin/codesign',['--verify','--deep','--strict',app],{stdio:'inherit'})
  const info=JSON.parse(execFileSync('/usr/bin/plutil',['-convert','json','-o','-',path.join(app,'Contents/Info.plist')],{encoding:'utf8'}))
  const transport=info.NSAppTransportSecurity
  if(transport?.NSAllowsArbitraryLoadsInWebContent!==true || transport.NSAllowsArbitraryLoads===true)throw new Error('DMG 缺少限定于 WebView 内容的 HTTP 配置，或错误开启了全局 ATS 放行')
  if(fs.readlinkSync(path.join(mount,'Applications'))!=='/Applications')throw new Error('DMG 缺少 Applications 安装快捷方式')
  const binary=path.join(app,'Contents/MacOS/ttt')
  const child=spawn(process.execPath,[path.join(root,'src/tests/project-edit-desktop.mjs')],{
    cwd:root,env:{...process.env,TTT_TEST_BINARY:binary},stdio:'inherit',
  })
  const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',resolve)})
  if(code!==0)throw new Error(`DMG 桌面集成验证失败：${code}`)
  console.log('PASS: verified mounted DMG, Applications shortcut, relocated application signature and installed runtime integration')
} finally {
  if(mounted)execFileSync('/usr/bin/hdiutil',['detach',mount],{stdio:'inherit'})
  fs.rmSync(temporary,{recursive:true,force:true})
}
