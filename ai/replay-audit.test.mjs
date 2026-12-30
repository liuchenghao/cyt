import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { ReportStore } from './reports.mjs'
import { compareReplay, replayProvenance, verifyReplayArchive } from './replay-audit.mjs'
const sha = value => createHash('sha256').update(value).digest('hex')
function fixture(id) {
  const spec='cypress/e2e/test.cy.js',name='saved state'
  const event=(phase,status,id,command='')=>({phase,status,id,command,spec,test:name,attempt:1,detail:'',receivedAt:Date.now(),runId:id})
  const raw={runId:id,summary:{passed:1,failed:0,cancelled:false,tests:[{spec,name,status:'passed',error:null,flaky:false,attempts:[{attempt:1,status:'passed',error:null}]}]},
    evidence:{request:{project:'/same/project',engine:'rust',specs:[spec],browser:'/chrome',runId:id,headless:true},sourceStability:{verified:true,changed:[]},truncated:false,testIsolation:true,retries:{runMode:0,openMode:0},
      specs:[{path:spec,content:'original source',sha256:sha('original source')}],
      provenance:{platform:'macos',arch:'aarch64',artifact:{sha256:sha('binary')},runnerVersion:'0.1',browser:{path:'/chrome',version:'89.0.4389.90'},config:{path:'cypress.config.js',sha256:sha('config')}},
      events:[event('test','running',1),event('command','running',2,'get "h1"'),event('command','passed',2,'get "h1"'),event('test','passed',1)]}}
  return raw
}
const provenance = raw => replayProvenance(raw,Buffer.from(JSON.stringify(raw)))
test('independent matching execution remains UNVERIFIED without identity, fixture and request evidence',()=>{
  const a=fixture('a'),b=fixture('b'),audit=compareReplay(a,b,provenance(a),provenance(b))
  assert.equal(audit.status,'MATCHED');assert.equal(audit.verified,false);assert.equal(audit.exactReplay,'UNVERIFIED')
  assert.equal(compareReplay(a,a,provenance(a),provenance(a)).status,'INCOMPLETE')
})
test('source, browser patch version, binary, config, actions, observations and attempts are compared strictly',()=>{
  for(const mutate of [
    b=>{b.evidence.specs[0].sha256=sha('changed')},
    b=>{b.evidence.provenance.browser.version='89.0.4389.91'},
    b=>{b.evidence.provenance.artifact.sha256=sha('binary2')},
    b=>{b.evidence.provenance.config.sha256=sha('config2')},
    b=>{b.evidence.request.specs.reverse();b.evidence.request.baseUrl='https://other.example'},
    b=>{b.evidence.events[2].detail='actual changed'},
    b=>{b.evidence.events[1].command='get "h2"';b.evidence.events[2].command='get "h2"'},
  ]) {
    const a=fixture('a'),b=fixture('b');mutate(b)
    assert.equal(compareReplay(a,b,provenance(a),provenance(b)).status,'DIFFERENT')
  }
})
test('missing, interrupted, duplicate, truncated and inconsistent evidence cannot match',()=>{
  for(const mutate of [
    b=>{b.evidence.events.pop()},b=>{b.evidence.events.push(b.evidence.events.at(-1))},
    b=>{b.evidence.events.splice(1,1)},b=>{b.evidence.truncated=true},
    b=>{b.interruption='stopped'},b=>{b.summary.cancelled=true},b=>{b.summary.passed=2},
    b=>{b.summary.tests[0].attempts=[]},b=>{b.evidence.provenance.browser.version=''},
    b=>{b.evidence.specs[0].sha256=null},b=>{b.evidence.request.untilCommand=1},
    b=>{b.evidence.sourceStability.verified=false},b=>{b.evidence.events.shift()},
    b=>{b.evidence.events.push(b.evidence.events[1],b.evidence.events[2])},
  ]) {
    const a=fixture('a'),b=fixture('b');mutate(b)
    assert.equal(compareReplay(a,b,provenance(a),provenance(b)).status,'INCOMPLETE')
  }
})
test('reports export provenance of redacted archived bytes and CLI rejects archive tampering',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ttt-v7-replay-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const store=new ReportStore(),write=id=>{
    const raw=fixture(id)
    raw.evidence.specs[0].content='password="secret-value"'
    return store.write({project:root,...raw,deferPostReview:true})
  }
  const a=write('a'),b=write('b')
  const read=report=>{
    const bytes=fs.readFileSync(path.join(report.directory,'evidence.json')),raw=JSON.parse(bytes)
    const p=JSON.parse(fs.readFileSync(path.join(report.directory,'replay-provenance.json')))
    assert.ok(!bytes.includes('secret-value'));verifyReplayArchive(raw,bytes,p)
    assert.equal(p.sources[0].snapshotSha256,sha(raw.evidence.specs[0].content))
    return {bytes,raw,p}
  }
  const v=read(a);read(b)
  assert.throws(()=>verifyReplayArchive({...v.raw,runId:'tampered'},Buffer.from('tampered'),v.p),/已改变/)
  const cli=()=>spawnSync(process.execPath,['scripts/verify-replay.mjs',a.directory,b.directory],{encoding:'utf8'})
  assert.equal(cli().status,0,cli().stderr)
  fs.appendFileSync(path.join(b.directory,'evidence.json'),'\n')
  const result=cli();assert.equal(result.status,1);assert.match(result.stderr,/已改变/)
})
