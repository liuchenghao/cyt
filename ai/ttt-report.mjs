import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { formatReport } from './report-format.mjs'
import { outputDirectory, writeNewOutput } from './output-files.mjs'

export function tttSummary(result, spec) {
  const runs = Array.isArray(result?.runs) ? result.runs : [{...result,spec}]
  const tests = runs.flatMap(run => (run.tests || []).map(test => {
    const state = test.state || test.attempts?.[test.attempts.length-1]?.state || 'pending'
    const last=test.attempts?.[test.attempts.length-1]
    const error = state==='failed' ? test.displayError || last?.error?.message || '' : ''
    const attempts = (test.attempts || []).map((item,index)=>({attempt:index+1,status:item.state,error:item.error?.message || ''}))
    return {attempts,flaky:state==='passed' && attempts.some(item=>item.status==='failed'),spec:run.spec?.relative || run.spec?.name || spec?.relative || '',name:Array.isArray(test.title)?test.title.join(' / '):String(test.title || ''),
      status:['passed','failed','pending','skipped'].includes(state)?state:'pending',error}
  }))
  if (!tests.length && result?.status==='failed') tests.push({spec:'',name:'Cypress 运行器错误',status:'failed',error:String(result.message || '运行未完成')})
  const stats = result?.stats || {}
  return {passed:result?.totalPassed ?? stats.passes ?? tests.filter(test=>test.status==='passed').length,
    failed:result?.totalFailed ?? stats.failures ?? tests.filter(test=>test.status==='failed').length,cancelled:false,tests}
}

export function writeTttReport(project, result, spec) {
  const summary = tttSummary(result,spec)
  const data = formatReport({project,summary,runId:spec?.relative || 'cypress-run',browser:result?.browserName || 'Cypress',
    durationMs:result?.totalDuration || result?.stats?.duration || 0})
  if (Buffer.byteLength(data.markdown)+Buffer.byteLength(data.document)>4*1024*1024) throw new Error('测试报告超过 4 MiB')
  const directory = writeNewOutput(outputDirectory(project,'reports'),`${data.createdAt.replace(/[^0-9]/g,'').slice(0,17)}-${randomUUID().slice(0,8)}`,
    [{name:'report.md',bytes:Buffer.from(data.markdown)},{name:'report.html',bytes:Buffer.from(data.document)}])
  return directory
}

export function attachReports(on, config) {
  const save = (result,spec) => {
    if (!result) return
    try { writeTttReport(config.projectRoot,result,spec) }
    catch(error) { console.error(`测试结果保持原样，报告生成失败：${error.message}`) }
  }
  on('after:spec',(spec,result)=>{save(result,spec)})
  on('after:run',result=>{save(result)})
}
