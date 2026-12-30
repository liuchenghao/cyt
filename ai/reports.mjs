import { randomUUID, createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { projectRoot } from './files.mjs'
import { outputDirectory, writeNewOutput } from './output-files.mjs'
import { formatReport, statusLabels, redactReportText } from './report-format.mjs'
import { evidenceFile, finalStateRecords, postRoundReview } from './post-round-review.mjs'
import { replayProvenance } from './replay-audit.mjs'

function validateSummary(summary) {
  if (!summary || !Number.isInteger(summary.passed) || summary.passed < 0 || !Number.isInteger(summary.failed) || summary.failed < 0
    || typeof summary.cancelled !== 'boolean' || !Array.isArray(summary.tests) || summary.tests.length > 10000
    || JSON.stringify(summary).length > 1024*1024) throw new Error('测试报告摘要无效或超过 1 MiB / 10000 个结果')
  for (const test of summary.tests) {
    if (!test || typeof test.spec !== 'string' || typeof test.name !== 'string' || !Object.hasOwn(statusLabels,test.status)
      || test.error != null && typeof test.error !== 'string'
      || test.attempts != null && (!Array.isArray(test.attempts) || test.attempts.length>11
        || test.attempts.some((attempt,index)=>attempt?.attempt!==index+1
          || attempt.status!==(index===test.attempts.length-1 ? test.status : 'failed')
          || attempt.error!=null && typeof attempt.error!=='string'))
      || test.flaky!=null && test.flaky!==(test.status==='passed' && test.attempts?.length>1)) throw new Error('测试报告用例结果无效')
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
      for(const attempt of test.attempts || []) if(attempt.error!=null)attempt.error=redactReportText(attempt.error,secret)
    }
    const recordOptions={round,browser:redactReportText(options.browser || '',secret),startedAt:options.startedAt || Date.now(),baseUrl:redactReportText(options.baseUrl || '',secret),overriddenSpecs:(options.overriddenSpecs || []).map(value=>redactReportText(value,secret))}
    const completedRounds=options.completedRounds ?? (options.incomplete || options.summary.cancelled || options.summary.tests.some(test=>test.status==='pinned') ? 0 : 1)
    const {markdown,document,createdAt,duration} = formatReport({...options,round,completedRounds,project:root},secret)
    if (Buffer.byteLength(markdown)+Buffer.byteLength(document)>4*1024*1024) throw new Error('测试报告超过 4 MiB')
    const reportId = randomUUID()
    const name = `${createdAt.replace(/[^0-9]/g,'').slice(0,17)}-${reportId.slice(0,8)}`
    if (options.evidence != null && (typeof options.evidence !== 'object' || Array.isArray(options.evidence) || Buffer.byteLength(JSON.stringify(options.evidence)) > 24*1024*1024
      || options.evidence.events != null && (!Array.isArray(options.evidence.events)
        || options.evidence.events.length > 20000 || options.evidence.events.some(event => !event || typeof event !== 'object' || Array.isArray(event)
          || event.attempt!=null && (!Number.isInteger(event.attempt) || event.attempt<0 || event.attempt>11)
          || ['phase','status','spec','test','command','detail'].some(key => event[key] != null && typeof event[key] !== 'string'))))) throw new Error('运行证据格式无效或超过 24 MiB')
    const raw = evidenceFile({version:1,project:root,runId:options.runId || '',round,createdAt,summary:options.summary,
      evidence:options.evidence || null,sourceReports:options.sourceReports || [],sourceFinalStates:options.sourceFinalStates,
      interruption:options.interruption || null},secret,redactReportText)
    const clean = JSON.parse(raw.bytes.toString())
    const post = options.deferPostReview ? null : postRoundReview({...clean,incomplete:Boolean(options.incomplete || options.summary.cancelled)})
    const reviewFiles = post?.files || []
    const provenance = {name:'replay-provenance.json',bytes:Buffer.from(JSON.stringify(replayProvenance(clean,raw.bytes),null,2)+'\n')}
    const outputFiles = [{name:'report.md',bytes:Buffer.from(markdown)},{name:'report.html',bytes:Buffer.from(document)},raw,provenance,...reviewFiles]
    const directory = writeNewOutput(outputDirectory(root,'reports'),name,outputFiles)
    this.records.set(reportId,{project:root,kind,summary:snapshot,directory,incomplete:Boolean(options.incomplete),
      interruption:typeof clean.interruption==='string' ? clean.interruption.slice(0,16000) : null,
      finalStates:kind==='run' ? finalStateRecords({...clean,evidencePath:path.join(directory,'evidence.json')}) : [],
      evidenceHash:createHash('sha256').update(raw.bytes).digest('hex'),
      truncated:Boolean(clean.evidence?.truncated),options:{...recordOptions,durationMs:duration}})
    while(this.records.size>200)this.records.delete(this.records.keys().next().value)
    return {reportId,directory,kind,round,postReview:post?.review || null,
      files:outputFiles.map(file=>({path:path.join(directory,file.name),mime:file.name.endsWith('.json')?'application/json':file.name.endsWith('.html')?'text/html':'text/markdown',content:file.bytes.toString('utf8')}))}
  }

  iterationEvidence(project, reportId, spec) {
    const root=projectRoot(project),record=this.records.get(reportId)
    if(!record || record.project!==root || record.kind!=='run') throw new Error('迭代需要当前项目的原始单轮报告，报告不存在或已过期')
    const file=path.join(record.directory,'evidence.json')
    if(fs.lstatSync(file).isSymbolicLink() || fs.statSync(file).size>32*1024*1024) throw new Error('原始报告证据无效')
    const bytes=fs.readFileSync(file)
    if(createHash('sha256').update(bytes).digest('hex')!==record.evidenceHash) throw new Error('原始报告证据已改变，请重新运行后迭代')
    const raw=JSON.parse(bytes)
    const engine=raw.evidence?.request?.engine==='cypress'?'cypress':'rust'
    const source=raw.evidence?.specs?.find(item=>item.path===spec)
    if(!source || typeof source.content!=='string' || !source.content.trim()) throw new Error('此轮缺少用例源码快照，无法根据旧版本迭代')
    const events=(raw.evidence?.events || []).filter(event=>event.spec===spec)
    let used=0
    const selected=events.filter(event=>{used+=JSON.stringify(event).length;return used<=150000})
    let finalBytes=0
    const finalStates=record.finalStates.filter(item=>item.spec===spec)
    const selectedStates=finalStates.filter(item=>{finalBytes+=JSON.stringify(item).length;return finalBytes<=100000})
    return {reportId,round:raw.round,runId:raw.runId,engine,evidencePath:file,source:source.content,
      tests:raw.summary.tests.filter(test=>test.spec===spec),events:selected,
      finalStates:selectedStates,
      truncated:Boolean(raw.evidence?.truncated || selected.length<events.length || selectedStates.length<finalStates.length),interruption:raw.interruption,
      exploration:{status:engine==='cypress'?'仅报告复盘，无实时观察':'未执行',records:[]},replay:{verified:false,status:'待核验'}}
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
    const summary={passed:0,failed:0,cancelled:cancelled || records.length<requestedRounds,tests:[]}
    for(const record of records) {
      summary.passed+=record.summary.passed;summary.failed+=record.summary.failed;summary.cancelled ||= record.summary.cancelled
      summary.tests.push(...record.summary.tests.map(test=>({...test,round:record.options.round})))
    }
    return this.write({project:root,summary,kind:'batch',runId:'batch',browser:records[0].options.browser,startedAt:records[0].options.startedAt,
      durationMs:records.reduce((total,record)=>total+record.options.durationMs,0),requestedRounds,baseUrl:records[0].options.baseUrl,
      overriddenSpecs:[...new Set(records.flatMap(record=>record.options.overriddenSpecs))],
      sourceReports:records.map(record=>({round:record.options.round,evidencePath:path.join(record.directory,'evidence.json'),truncated:record.truncated})),
      sourceFinalStates:records.flatMap(record=>record.finalStates),
      interruption:records.filter(record=>record.interruption).map(record=>`第 ${record.options.round} 轮：${record.interruption}`).join('\n').slice(0,16000) || null,
      completedRounds:records.filter(record=>!record.incomplete&&!record.summary.cancelled&&!record.summary.tests.some(test=>test.status==='pinned')).length,incomplete:cancelled || records.length<requestedRounds || records.some(record=>record.incomplete)},secret)
  }
}
