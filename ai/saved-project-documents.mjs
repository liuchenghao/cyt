import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { projectRoot, readSpec } from './files.mjs'
import { artifactBytes, buildProjectArtifacts } from './project-artifacts.mjs'
import { outputDirectory, writeNewOutput } from './output-files.mjs'
import { documentationRevision, validateDocumentation } from './project-documentation.mjs'

export function loadSavedProject(project) {
  const root = projectRoot(project)
  let manifestPath = path.join(root,'.ttt-project.json')
  let stat = fs.lstatSync(manifestPath, {throwIfNoEntry:false})
  if (!stat) {
    manifestPath = path.join(root,'.cypress-tauri-project.json')
    stat = fs.lstatSync(manifestPath)
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 1024*1024) throw new Error('生成项目的批次信息文件无效')
  const manifest = JSON.parse(fs.readFileSync(manifestPath,'utf8'))
  if (!['ttt-generated-project','cypress-tauri-generated-project'].includes(manifest.type) || !Array.isArray(manifest.files)) throw new Error('当前目录不是本工具生成的批次项目')
  const specs = manifest.files.filter(file=>typeof file==='string' && file.includes('.cy.'))
  if (!specs.length || specs.length>50 || new Set(specs).size!==specs.length) throw new Error('生成项目的规格清单无效')
  const files=specs.map(input=>{const file=readSpec(root,input,true);return {path:file.relative,content:file.original}})
  if (files.reduce((bytes,file)=>bytes+Buffer.byteLength(file.content),0)>2*1024*1024) throw new Error('生成项目的规格超过 2 MiB')
  const configPath=path.join(root,'cypress.config.js')
  const configStat=fs.lstatSync(configPath)
  if(configStat.isSymbolicLink()||!configStat.isFile()||configStat.size>1024*1024)throw new Error('项目配置文件无效')
  const configuration=fs.readFileSync(configPath,'utf8')
  const revision=createHash('sha256').update(JSON.stringify({files,configuration,manifest})).digest('hex')
  const documentation=manifest.documentationRevision===documentationRevision(files)?validateDocumentation(manifest.documentation,files):undefined
  return {project:root,projectName:manifest.projectName || path.basename(root),summary:manifest.summary || '',source:manifest.source || '',baseUrl:manifest.baseUrl || '',files,revision,documentation}
}

export function buildSavedDocuments({project,revision,design},secret) {
  const data=loadSavedProject(project)
  if(data.revision!==revision)throw new Error('规格已变化，请重新生成项目文档')
  const artifacts=buildProjectArtifacts(data,design,secret)
  if(loadSavedProject(project).revision!==data.revision)throw new Error('规格已变化，请重新生成项目文档')
  const directory=writeNewOutput(outputDirectory(data.project,'docs'),`generated-${randomUUID().slice(0,8)}`,
    artifacts.map(file=>({name:path.basename(file.path),bytes:artifactBytes(file)})))
  return {directory,artifacts:artifacts.map(file=>({...file,path:path.join(directory,path.basename(file.path))}))}
}
