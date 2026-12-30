#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { buildXmind } from '../../../../ai/render-project-artifacts.mjs'

if(process.argv.length !== 4)throw new Error('用法：node build_xmind.mjs tree.json 输出.xmind')
const destination=path.resolve(process.argv[3])
fs.mkdirSync(path.dirname(destination),{recursive:true})
fs.writeFileSync(destination,buildXmind(JSON.parse(fs.readFileSync(process.argv[2],'utf8'))))
console.log(destination)
