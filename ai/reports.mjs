import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { projectRoot } from './files.mjs'
import { outputDirectory, writeNewOutput } from './output-files.mjs'
import { formatReport, statusLabels, redactReportText } from './report-format.mjs'

function validateSummary(summary) {
  if (!summary || !Number.isInteger(summary.passed) || summary.passed < 0 || !Number.isInteger(summary.failed) || summary.failed < 0
    || typeof summary.cancelled !== 'boolean' || !Array.isArray(summary.tests) || summary.tests.length > 10000
    || JSON.stringify(summary).length > 1024*1024) throw new Error('测试报告摘要无效或超过 1 MiB / 10000 个结果')
  for (const test of summary.tests) {
    if (!test || typeof test.spec !== 'string' || typeof test.name !== 'string' || !Object.hasOwn(statusLabels,test.status)
      || test.error != null && typeof test.error !== 'string') throw new Error('测试报告用例结果无效')
  }
}

export class ReportStore {
  constructor() { this.records = new Map() }

  write(options, secret='') {
    const root = projectRoot(options.project)
    validateSummary(options.summary)
    const kind=options.kind || 'run'
    const round=options.round ?? 1
    if (!['run','batch'].includes(kind)||!Number.isInteger(round)||round<1||round>100)throw new Error('报告类型或轮次无效')
    if(options.overriddenSpecs!=null&&(!Array.isArray(options.overriddenSpecs)||options.overriddenSpecs.some(value=>typeof value!=='string')))throw new Error('会话覆盖规格清单无效')
    const snapshot=JSON.parse(JSON.stringify(options.summary))
    for(const test of snapshot.tests) {
      test.name=redactReportText(test.name,secret);test.spec=redactReportText(test.spec,secret)
      if(test.error!=null)test.error=redactReportText(test.error,secret)
    }
    const recordOptions={round,browser:redactReportText(options.browser || '',secret),startedAt:options.startedAt || Date.now(),baseUrl:redactReportText(options.baseUrl || '',secret),overriddenSpecs:(options.overriddenSpecs || []).map(value=>redactReportText(value,secret))}
    const completedRounds=options.completedRounds ?? (options.summary.cancelled || options.summary.tests.some(test=>test.status==='pinned') ? 0 : 1)
    const {markdown,document,createdAt,duration} = formatReport({...options,round,completedRounds,project:root},secret)
    if (Buffer.byteLength(markdown)+Buffer.byteLength(document)>4*1024*1024) throw new Error('测试报告超过 4 MiB')
    const reportId = randomUUID()
    const name = `${createdAt.replace(/[^0-9]/g,'').slice(0,17)}-${reportId.slice(0,8)}`
    const directory = writeNewOutput(outputDirectory(root,'reports'),name,[{name:'report.md',bytes:Buffer.from(markdown)},{name:'report.html',bytes:Buffer.from(document)}])
    this.records.set(reportId,{project:root,kind,summary:snapshot,options:{...recordOptions,durationMs:duration}})
    while(this.records.size>200)this.records.delete(this.records.keys().next().value)
    return {reportId,directory,kind,round,files:[{path:path.join(directory,'report.md'),mime:'text/markdown',content:markdown},{path:path.join(directory,'report.html'),mime:'text/html',content:document}]}
  }

  batch({project,reportIds,requestedRounds,cancelled=false},secret='') {
    const root=projectRoot(project)
    if (!Array.isArray(reportIds)||!reportIds.length||reportIds.length>100||new Set(reportIds).size!==reportIds.length
      || !Number.isInteger(requestedRounds)||requestedRounds<reportIds.length||requestedRounds>100||typeof cancelled!=='boolean') throw new Error('批次报告参数无效')
    const records=reportIds.map(id=>{
      const record=this.records.get(id)
      if (!record||record.project!==root) throw new Error('报告不存在、已过期或不属于当前项目')
      if (record.kind!=='run')throw new Error('批次报告只能汇总原始运行报告，不能重复汇总已有批次')
      return record
    })
    const summary={passed:0,failed:0,cancelled:records.length<requestedRounds,tests:[]}
    for(const record of records) {
      summary.passed+=record.summary.passed;summary.failed+=record.summary.failed;summary.cancelled ||= record.summary.cancelled
      summary.tests.push(...record.summary.tests.map(test=>({...test,round:record.options.round})))
    }
    return this.write({project:root,summary,kind:'batch',runId:'batch',browser:records[0].options.browser,startedAt:records[0].options.startedAt,
      durationMs:records.reduce((total,record)=>total+record.options.durationMs,0),requestedRounds,baseUrl:records[0].options.baseUrl,
      overriddenSpecs:[...new Set(records.flatMap(record=>record.options.overriddenSpecs))],
      completedRounds:records.filter(record=>!record.summary.cancelled&&!record.summary.tests.some(test=>test.status==='pinned')).length,incomplete:records.length<requestedRounds},secret)
  }
}
