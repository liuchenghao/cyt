import fs from 'node:fs'
import path from 'node:path'
import { compareReplay, verifyReplayArchive } from '../ai/replay-audit.mjs'

const args = process.argv.slice(2)
if (args.length !== 2) throw new Error('用法：npm run verify:replay -- 基线报告目录 重放报告目录')
function load(directory) {
  const read = name => {
    const file = path.join(directory,name)
    if (!fs.statSync(file).isFile() || fs.statSync(file).size > 32*1024*1024) throw new Error('证据文件无效或超过 32 MiB')
    return fs.readFileSync(file)
  }
  const bytes=read('evidence.json'), raw=JSON.parse(bytes), provenance=JSON.parse(read('replay-provenance.json'))
  verifyReplayArchive(raw,bytes,provenance)
  return {raw,provenance}
}
const left=load(args[0]),right=load(args[1])
const audit=compareReplay(left.raw,right.raw,left.provenance,right.provenance)
console.log(JSON.stringify(audit,null,2))
if (audit.status !== 'MATCHED') process.exitCode=1
