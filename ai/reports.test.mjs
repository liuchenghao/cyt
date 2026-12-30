import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ReportStore } from './reports.mjs'
import { redactReportText } from './report-format.mjs'
import { writeTttReport, tttSummary } from './ttt-report.mjs'

function directory(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'cypress-reports-test-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root}
const result=(status,error=null)=>({spec:'cypress/e2e/test.cy.js',name:'case',status,error})
const pass={passed:1,failed:0,cancelled:false,tests:[result('passed')]}

test('Windows namespaced projects export reports without the Node drive-root EISDIR probe', t => {
  const project=directory(t)
  const windowsProject=String.raw`\\?\C:\Users\Administrator\测试 项目`
  const legacy=fs.realpathSync, native=fs.realpathSync.native
  const calls=[]
  t.mock.method(fs,'realpathSync',(input,...args)=>{
    if(input===windowsProject)throw Object.assign(new Error("EISDIR: illegal operation on a directory, lstat 'C:'"),{code:'EISDIR',path:'C:',syscall:'lstat'})
    return legacy(input,...args)
  })
  t.mock.method(fs.realpathSync,'native',(input,...args)=>{
    calls.push(input)
    return native(input===windowsProject?project:input,...args)
  })
  const summary={passed:5,failed:1,cancelled:false,tests:[...Array.from({length:5},()=>result('passed')),result('failed','找不到元素')]}
  const before=JSON.stringify(summary)
  const report=new ReportStore().write({project:windowsProject,summary,round:1})
  assert.ok(calls.includes(windowsProject),'the native resolver must receive the original extended path')
  assert.equal(JSON.stringify(summary),before)
  assert.match(report.files[0].content,/通过：5/)
  assert.match(report.files[0].content,/失败：1/)
  assert.match(report.files[0].content,/找不到元素/)
  for(const file of report.files)assert.equal(fs.readFileSync(file.path,'utf8'),file.content)
})

test('native project resolution still rejects files and propagates access errors without partial reports', t => {
  const project=directory(t), file=path.join(project,'not-a-project.txt')
  fs.writeFileSync(file,'unchanged')
  const store=new ReportStore()
  assert.throws(()=>store.write({project:file,summary:pass}),/project 必须是目录/)
  const denied=Object.assign(new Error('access denied'),{code:'EACCES'})
  t.mock.method(fs.realpathSync,'native',()=>{throw denied})
  assert.throws(()=>store.write({project,summary:pass}),error=>error===denied)
  assert.equal(fs.existsSync(path.join(project,'reports')),false)
  assert.equal(fs.readFileSync(file,'utf8'),'unchanged')
})

test('reports preserve actual failures, escape HTML and redact secrets without changing inputs',t=>{
  const project=directory(t)
  const store=new ReportStore()
  const summary={passed:1,failed:1,cancelled:false,tests:[result('passed'),{...result('failed','api-secret Bearer real-token password=private\nAuthorization: Basic dXNlcjpwYXNz\npassword="two word secret"'),name:'<script>alert(1)</script>'}]}
  const original=JSON.stringify(summary)
  const report=store.write({project,summary,runId:'run-1',browser:'webview',durationMs:125,overriddenSpecs:['cypress/e2e/test.cy.js']},'api-secret')
  assert.equal(JSON.stringify(summary),original)
  for(const file of report.files){
    assert.equal(fs.readFileSync(file.path,'utf8'),file.content)
    assert.equal(file.content.includes('api-secret'),false)
    assert.equal(file.content.includes('real-token'),false)
    assert.equal(file.content.includes('password=private'),false)
    assert.equal(file.content.includes('dXNlcjpwYXNz'),false)
    assert.equal(file.content.includes('word secret'),false)
  }
  const markdown=report.files[0].content
  assert.match(markdown,/总体状态：失败/)
  assert.match(markdown,/通过：1/)
  assert.match(markdown,/失败：1/)
  assert.match(markdown,/会话覆盖规格/)
  const html=report.files[1].content
  assert.equal(html.includes('<script>'),false)
  assert.match(html,/&lt;script&gt;/)
  assert.match(html,/Content-Security-Policy/)
})

test('pinned/cancelled results are not written as complete passes and report writes never overwrite previous files',t=>{
  const project=directory(t)
  const store=new ReportStore()
  const pinned=store.write({project,summary:{passed:0,failed:0,cancelled:false,tests:[result('pinned')]},untilCommand:3})
  assert.match(pinned.files[0].content,/总体状态：定点未完成/)
  assert.match(pinned.files[0].content,/已完成轮次：0 \/ 1/)
  const stopped=store.write({project,summary:{passed:0,failed:0,cancelled:true,tests:[]}})
  assert.match(stopped.files[0].content,/总体状态：已停止/)
  assert.notEqual(stopped.directory,pinned.directory)
  assert.ok(fs.existsSync(pinned.files[0].path))
})

test('batch reports only aggregate trusted stored results, reject foreign/missing IDs and show missing rounds as incomplete',t=>{
  const project=directory(t)
  const other=directory(t)
  const store=new ReportStore()
  const first=store.write({project,summary:pass})
  const second=store.write({project,summary:{passed:0,failed:1,cancelled:false,tests:[result('failed','actual failure')]}})
  first.files[0].content='fake 999 passed'
  const batch=store.batch({project,reportIds:[first.reportId,second.reportId],requestedRounds:2,summary:{passed:999}})
  assert.match(batch.files[0].content,/通过：1/)
  assert.match(batch.files[0].content,/失败：1/)
  assert.doesNotMatch(batch.files[0].content,/fake 999 passed|通过：999(?:\D|$)/)
  assert.throws(()=>store.batch({project:other,reportIds:[first.reportId],requestedRounds:1}),/不属于/)
  assert.throws(()=>store.batch({project,reportIds:['missing'],requestedRounds:1}),/不存在/)
  assert.throws(()=>store.batch({project,reportIds:[first.reportId,first.reportId],requestedRounds:2}),/无效/)
  const partial=store.batch({project,reportIds:[first.reportId],requestedRounds:3,cancelled:true})
  assert.match(partial.files[0].content,/总体状态：批次未完成/)
  assert.match(partial.files[0].content,/已完成轮次：1 \/ 3/)
})

test('aggregate IDs cannot be re-used to double-count a single actual run',t=>{
  const project=directory(t)
  const store=new ReportStore()
  const first=store.write({project,summary:pass})
  const aggregate=store.batch({project,reportIds:[first.reportId],requestedRounds:1})
  assert.throws(()=>store.batch({project,reportIds:[first.reportId,aggregate.reportId],requestedRounds:2}),/原始运行报告/)
  assert.throws(()=>store.batch({project,reportIds:[aggregate.reportId],requestedRounds:1}),/原始运行报告/)
})

test('spec compilation interruptions appear in both report formats without counting as failed cases',t=>{
  const project=directory(t),store=new ReportStore()
  const first=store.write({project,summary:pass})
  const second=store.write({project,round:2,summary:{passed:0,failed:0,cancelled:false,tests:[]},
    incomplete:true,interruption:'broken.cy.js: 编译失败 <tag> private-value'},'private-value')
  const batch=store.batch({project,reportIds:[first.reportId,second.reportId],requestedRounds:2})
  for(const report of [second,batch]) {
    for(const file of report.files.slice(0,2)) {
      assert.match(file.content,/运行中断/)
      assert.match(file.content,/broken\.cy\.js: 编译失败 &lt;tag&gt; &lt;REDACTED&gt;/)
      assert.doesNotMatch(file.content,/private-value/)
    }
    assert.match(report.files[0].content,/失败：0/)
  }
  assert.match(batch.files[0].content,/第 2 轮：broken\.cy\.js/)
  assert.match(batch.files[0].content,/已完成轮次：1 \/ 2/)
})

test('redaction covers Basic authorization and full quoted multiword credentials',()=>{
  for(const value of ['Authorization: Basic dXNlcjpwYXNz','Authorization="Bearer real-token secret tail"','password="two word secret"',"password='other multiword secret'",'"apiKey": "quoted token value"']) {
    const text=redactReportText(value)
    for(const secret of ['dXNlcjpwYXNz','real-token','secret tail','word secret','multiword secret','quoted token value'])assert.equal(text.includes(secret),false)
    assert.match(text,/REDACTED/)
  }
})

test('original round ordinals survive missing earlier exports',t=>{
  const project=directory(t)
  const store=new ReportStore()
  const second=store.write({project,summary:pass,round:2})
  assert.match(second.files[0].content,/\| 1 \| 2 \| cypress/)
  const partial=store.batch({project,reportIds:[second.reportId],requestedRounds:3})
  assert.match(partial.files[0].content,/\| 1 \| 2 \| cypress/)
  assert.match(partial.files[0].content,/批次未完成/)
})

test('stored report snapshots cannot change or leak an old key after callers mutate inputs or rotate credentials',t=>{
  const project=directory(t)
  const store=new ReportStore()
  const summary={passed:1,failed:0,cancelled:false,tests:[result('passed','old-api-key')]}
  const first=store.write({project,summary},'old-api-key')
  summary.passed=999;summary.tests[0].error='mutated'
  const batch=store.batch({project,reportIds:[first.reportId],requestedRounds:1},'new-api-key')
  assert.match(batch.files[0].content,/通过：1/)
  assert.equal(batch.files[0].content.includes('old-api-key'),false)
  assert.equal(batch.files[0].content.includes('mutated'),false)
})

test('report output refuses a reports symlink and invalid summary data',t=>{
  const project=directory(t)
  const outside=directory(t)
  fs.symlinkSync(outside,path.join(project,'reports'))
  const store=new ReportStore()
  assert.throws(()=>store.write({project,summary:pass}),/符号链接/)
  assert.deepEqual(fs.readdirSync(outside),[])
  assert.throws(()=>store.write({project,summary:{...pass,passed:'1'}}),/摘要无效/)
})

test('official Cypress result adapters keep failed/pending tests and produce Markdown/HTML files',t=>{
  const project=directory(t)
  const data={stats:{passes:1,failures:1,duration:32},tests:[
    {title:['suite','pass'],state:'passed',attempts:[{state:'failed',error:{message:'old retry failure'}},{state:'passed'}]},
    {title:['suite','fail'],state:'failed',attempts:[{error:{message:'actual error <script>'}}]},
    {title:['suite','pending'],state:'pending',attempts:[]},
  ]}
  const summary=tttSummary(data,{relative:'cypress/e2e/official.cy.js'})
  assert.equal(summary.passed,1)
  assert.equal(summary.failed,1)
  assert.deepEqual(summary.tests.map(test=>test.status),['passed','failed','pending'])
  assert.equal(summary.tests[0].error,'','successful retry must not be shown as a final error')
  const output=writeTttReport(project,data,{relative:'cypress/e2e/official.cy.js'})
  assert.ok(fs.existsSync(path.join(output,'report.md')))
  assert.match(fs.readFileSync(path.join(output,'report.html'),'utf8'),/actual error &lt;script&gt;/)
})

test('post-round review retains redacted raw structure without fabricating observations, replay or business success',t=>{
  const project=directory(t),store=new ReportStore()
  const evidence={request:{browser:'webview://tauri',password:'private',apiKey:'key-1'},initialFixture:null,finalState:null,
    specs:[{path:result('passed').spec,content:'// key-1\nit("case",()=>{})'}],
    events:[{phase:'command',status:'running',spec:result('passed').spec,test:'case',command:'should "have.text", "expected"'},
      {phase:'command',status:'passed',spec:result('passed').spec,test:'case',command:'should "have.text", "expected"',detail:''},
      {phase:'command',status:'passed',spec:result('passed').spec,test:'other case',command:'should "exist"',detail:''}]}
  const before=JSON.stringify(evidence)
  const report=store.write({project,summary:pass,runId:'raw',evidence},'key-1')
  assert.equal(JSON.stringify(evidence),before,'raw caller data must not be mutated')
  const raw=JSON.parse(report.files.find(file=>file.path.endsWith('/evidence.json')).content)
  assert.equal(raw.evidence.events.length,3)
  assert.equal(raw.evidence.events[1].command,evidence.events[1].command)
  assert.equal(raw.evidence.request.password,'<REDACTED>')
  assert.doesNotMatch(JSON.stringify(raw.evidence),/private|key-1/)
  assert.equal(raw.summary.passed,1)
  const review=report.postReview
  assert.equal(review.phase,'after-rounds')
  assert.equal(review.exploration.status,'未执行')
  assert.deepEqual(review.exploration.records,[])
  assert.equal(review.replay.verified,false)
  assert.equal(review.finalStates.length,2)
  assert.equal(review.finalStates[0].executionStatus,'passed')
  assert.equal(review.finalStates[0].actual,null)
  assert.equal(review.finalStates[0].verdict,'UNVERIFIED')
  assert.equal(review.finalStates[0].evidenceRef,'evidence.json#/evidence/events/1')
  assert.equal(review.finalStates[1].summaryPresent,false,'observed assertions without summary results must remain visible')
  assert.equal(review.finalStates[1].executionStatus,'unreported')
  assert.deepEqual(review.newPaths,[])
  assert.deepEqual(review.findings,[])
  assert.ok(report.files.some(file=>file.path.endsWith('/setup-test-qa-skill.md')))
})

test('normal rounds defer QA until aggregation and each original evidence file stays unchanged',t=>{
  const project=directory(t),store=new ReportStore()
  const first=store.write({project,summary:pass,round:1,deferPostReview:true,evidence:{events:[]}})
  const firstPath=first.files.find(file=>file.path.endsWith('/evidence.json')).path
  const before=fs.readFileSync(firstPath,'utf8')
  assert.equal(first.postReview,null)
  assert.equal(first.files.length,4)
  const second=store.write({project,summary:{passed:0,failed:1,cancelled:false,tests:[result('failed','actual failure')]},round:2,deferPostReview:true})
  const aggregate=store.batch({project,reportIds:[first.reportId,second.reportId],requestedRounds:2})
  assert.equal(fs.readFileSync(firstPath,'utf8'),before)
  assert.equal(aggregate.postReview.evidence.sourceReports.length,2)
  assert.equal(aggregate.postReview.evidence.sourceReports[0].evidencePath,firstPath)
  assert.equal(aggregate.postReview.findings.length,1)
  assert.equal(aggregate.postReview.findings[0].round,2)
  assert.equal(aggregate.postReview.findings[0].classification,'待归类')
  assert.equal(aggregate.postReview.findings[0].exactReplay,'UNVERIFIED')
  assert.equal(aggregate.postReview.findings[0].revision,null)
  assert.equal(aggregate.postReview.incomplete,false)
  assert.ok(aggregate.postReview.finalStates.every(state=>state.verdict==='UNVERIFIED'))
})

test('interrupted runs preserve available evidence and do not count as complete rounds',t=>{
  const project=directory(t),store=new ReportStore()
  const interrupted=store.write({project,summary:pass,incomplete:true,interruption:'browser disconnected',deferPostReview:true,evidence:{events:[],truncated:true}})
  assert.match(interrupted.files[0].content,/已完成轮次：0 \/ 1/)
  const batch=store.batch({project,reportIds:[interrupted.reportId],requestedRounds:1})
  assert.match(batch.files[0].content,/已完成轮次：0 \/ 1/)
  assert.equal(batch.postReview.incomplete,true)
  assert.equal(batch.postReview.evidence.truncated,true,'aggregate must retain truncation of any original round')
  const raw=JSON.parse(interrupted.files.find(file=>file.path.endsWith('/evidence.json')).content)
  assert.equal(raw.interruption,'browser disconnected')
  assert.equal(raw.evidence.truncated,true)
  assert.equal(raw.summary.passed,1,'confirmed results remain intact despite interruption')
  const cancelled=store.batch({project,reportIds:[interrupted.reportId],requestedRounds:1,cancelled:true})
  assert.equal(cancelled.postReview.incomplete,true)
})

test('aggregate final-state rows retain each original assertion, round and evidence position',t=>{
  const project=directory(t),store=new ReportStore()
  const command=(status,text)=>({phase:'command',status,spec:result('passed').spec,test:'case',command:text})
  const first=store.write({project,summary:pass,round:1,deferPostReview:true,evidence:{events:[
    command('running','should "exist"'),command('passed','should "exist"'),command('passed','and "be.visible"'),
  ]}})
  const second=store.write({project,summary:pass,round:2,deferPostReview:true,evidence:{events:[command('passed','should "have.text", "other"')]}})
  const aggregate=store.batch({project,reportIds:[first.reportId,second.reportId],requestedRounds:2})
  const states=aggregate.postReview.finalStates
  assert.deepEqual(states.map(state=>state.round),[1,1,2])
  assert.deepEqual(states.map(state=>state.expected),['should "exist"','and "be.visible"','should "have.text", "other"'])
  assert.deepEqual(states.map(state=>state.evidenceRef),[
    `${path.join(first.directory,'evidence.json')}#/evidence/events/1`,
    `${path.join(first.directory,'evidence.json')}#/evidence/events/2`,
    `${path.join(second.directory,'evidence.json')}#/evidence/events/0`,
  ])
  assert.ok(states.every(state=>state.actual===null&&state.verdict==='UNVERIFIED'))
})

test('stopped cases retain observed assertions and unfinished cases in single-run and batch reviews',t=>{
  const project=directory(t),store=new ReportStore()
  const summary={passed:0,failed:0,cancelled:true,tests:[]}
  const evidence={events:[
    {phase:'test',status:'running',spec:'a.cy.js',test:'stopped after assertion'},
    {phase:'command',status:'passed',spec:'a.cy.js',test:'stopped after assertion',command:'should "exist"'},
    {phase:'test',status:'running',spec:'b.cy.js',test:'stopped before assertion'},
  ]}
  const report=store.write({project,summary,evidence,round:3})
  assert.equal(report.postReview.finalStates.length,2)
  assert.ok(report.postReview.finalStates.every(state=>state.executionStatus==='cancelled'&&!state.summaryPresent&&state.verdict==='UNVERIFIED'))
  assert.equal(report.postReview.finalStates[0].evidenceRef,'evidence.json#/evidence/events/1')
  assert.equal(report.postReview.finalStates[1].evidenceRef,'evidence.json#/evidence/events/2')
  const batch=store.batch({project,reportIds:[report.reportId],requestedRounds:3})
  assert.equal(batch.postReview.finalStates.length,2)
  assert.ok(batch.postReview.finalStates.every(state=>state.round===3&&state.evidenceRef.startsWith(path.join(report.directory,'evidence.json'))))
  assert.match(batch.files[0].content,/通过：0/)
  assert.match(batch.files[0].content,/已完成轮次：0 \/ 3/)
})

test('malformed evidence is rejected before creating report output',t=>{
  const project=directory(t),store=new ReportStore()
  for(const evidence of [[],{events:{}},{events:[null]},{events:[{command:42}]},{events:Array.from({length:20001},()=>({}))}]) {
    assert.throws(()=>store.write({project,summary:pass,evidence}),/运行证据格式/)
  }
  assert.equal(fs.existsSync(path.join(project,'reports')),false)
})

test('one round preserves retry failures but takes final assertions only from the last attempt',t=>{
  const project=directory(t),store=new ReportStore()
  const recovered={...result('passed'),flaky:true,attempts:[
    {attempt:1,status:'failed',error:'first failure: original-secret'},
    {attempt:2,status:'passed',error:null},
  ]}
  const summary={...pass,tests:[recovered]}
  const evidence={events:[
    {phase:'command',status:'failed',spec:recovered.spec,test:recovered.name,attempt:1,command:'should "eq", "ready"'},
    {phase:'command',status:'passed',spec:recovered.spec,test:recovered.name,attempt:2,command:'then { subject should "eq", "ready" }'},
  ]}
  const run=store.write({project,summary,evidence},'original-secret')
  const batch=store.batch({project,reportIds:[run.reportId],requestedRounds:1})
  for(const report of [run,batch]) {
    assert.ok(report.files.every(file=>!file.content.includes('original-secret')))
    for(const file of report.files.slice(0,2)) {
      assert.match(file.content,/重试后通过（不稳定）/)
      assert.match(file.content,/第 1 次：失败 · first failure/)
      assert.match(file.content,/第 2 次：通过/)
    }
    assert.match(report.files[0].content,/已完成轮次：1 \/ 1/)
    assert.equal(report.postReview.findings.length,0)
    assert.equal(report.postReview.unstable.length,1)
    assert.deepEqual(report.postReview.finalStates.map(s=>[s.attempt,s.expected]),[[2,evidence.events[1].command]])
  }
  const truncated=store.write({project,summary,evidence:{truncated:true,events:evidence.events.slice(0,1)}},'original-secret')
  assert.equal(truncated.postReview.finalStates[0].expected,null)
})
