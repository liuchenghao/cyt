import { Worker } from 'node:worker_threads'
import { REQUIREMENTS_FILE_BYTES, REQUIREMENTS_FILE_MIB } from './requirements-limits.mjs'

export function parseRequirementsDocument({name, content}) {
  if (typeof name !== 'string' || !name || name.length > 500 || /[\r\n\0]/.test(name)) throw new Error('需求文档文件名无效')
  if (!/\.(docx?|html?|txt|text|md|markdown|json)$/i.test(name)) throw new Error('支持 DOC、DOCX、HTML、TXT、MD、JSON 需求文档')
  if (typeof content !== 'string') throw new Error('需求文档内容无效')
  if (content.length > Math.ceil(REQUIREMENTS_FILE_BYTES/3)*4) throw new Error(`需求文档超过本地解析文件上限 ${REQUIREMENTS_FILE_MIB} MiB，请拆分附件后重试`)
  // Avoid a repeated-group regexp: large valid base64 can overflow the regexp stack.
  const bytes = Buffer.from(content, 'base64')
  if (!bytes.length || bytes.toString('base64') !== content) throw new Error('需求文档为空或 Base64 内容无效')
  if (bytes.length > REQUIREMENTS_FILE_BYTES) throw new Error(`需求文档超过本地解析文件上限 ${REQUIREMENTS_FILE_MIB} MiB，请拆分附件后重试`)
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./requirements-worker.mjs', import.meta.url), {
      workerData:{name,bytes},execArgv:[],resourceLimits:{maxOldGenerationSizeMb:256},
    })
    const timer = setTimeout(() => { void worker.terminate(); reject(new Error('需求文档解析超时，请拆分文档后重试')) },30000)
    worker.once('message', result => {clearTimeout(timer); void worker.terminate(); result.error ? reject(new Error(result.error)) : resolve(result)})
    worker.once('error', () => {clearTimeout(timer); reject(new Error('需求文档解析失败或超过内存限制'))})
    worker.once('exit', code => {clearTimeout(timer); if(code !== 0) reject(new Error('需求文档解析进程已退出'))})
  })
}
