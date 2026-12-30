import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { compareReplay, verifyReplayArchive } from '../../ai/replay-audit.mjs'

// Uses the running, freshly built desktop app and local, independently authored
// fixtures. It does not change browser/model settings or run a user's project.
const output=path.resolve(process.env.TTT_V7_FIXTURE_OUTPUT || path.join(os.tmpdir(),`ttt-v7-${randomUUID()}`))
await fs.mkdir(output,{recursive:false})
let current
const html=label=>`<!doctype html><meta charset="utf-8"><h1>${label}</h1><input id="value"><button id="save">保存</button><output>idle</output><script>
 document.querySelector('#save').onclick=()=>fetch('/saved',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({value:document.querySelector('#value').value})}).then(r=>r.json()).then(v=>{localStorage.setItem('saved',v.value);document.querySelector('output').textContent=v.value})
</script>`
const server=http.createServer((request,response)=>{
  if(request.method==='GET') {
    response.writeHead(200,{'content-type':'text/html;charset=utf-8'});response.end(html(current?.label || 'unset'));return
  }
  let body=''
  request.on('data',chunk=>{body+=chunk})
  request.on('end',()=>{
    const parsed=JSON.parse(body)
    current.state={value:parsed.value}
    current.requests.push({method:request.method,url:request.url,body:parsed,response:{status:200,body:parsed}})
    response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify(parsed))
  })
})
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
const baseUrl=`http://127.0.0.1:${server.address().port}`
async function call(command,args={}) {
  const response=await fetch('http://127.0.0.1:14721/call',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({command,args}),signal:AbortSignal.timeout(120000)})
  const reply=await response.json()
  if(!reply.ok)throw new Error(reply.error)
  return reply.data
}
const records=[],audits=[]
try {
  const info=await call('app_info')
  await fs.writeFile(path.join(output,'app-info.json'),JSON.stringify(info,null,2),{flag:'wx'})
  const browsers=['chrome','firefox','webview'].map(name=>{
    const browser=info.browsers.find(b=>b.name===name)
    assert.ok(browser,`V7 requires installed ${name}`);return browser
  })
  for (const label of ['cart','preferences']) {
    const project=path.join(output,label),spec=`cypress/e2e/${label}/save.cy.js`,value=`${label}-value`
    const source=`it('${label} persists final state',()=>{cy.visit('/');cy.clearLocalStorage();cy.get('h1').should('have.text','${label}');cy.get('#value').type('${value}');cy.get('#save').click();cy.get('output').should('have.text','${value}');cy.getLocalStorage('saved').should('eq','${value}')})`
    await fs.mkdir(path.dirname(path.join(project,spec)),{recursive:true})
    await fs.writeFile(path.join(project,spec),source,{flag:'wx'})
    await fs.writeFile(path.join(project,'cypress.config.js'),`export default {e2e:{baseUrl:'${baseUrl}',testIsolation:true}}`,{flag:'wx'})
    for(const browser of browsers) {
      const captures=[]
      for(let repeat=1;repeat<=2;repeat++) {
        const runId=`v7-${label}-${browser.name}-${repeat}-${randomUUID()}`
        // An independent server-state reset, with observed before/after values.
        current={label,state:{value:null},requests:[]}
        const initial=structuredClone(current.state)
        const result=await call('run_specs',{request:{project,specs:[spec],browser:browser.path,headless:true,runId}})
        const saved={runId,browser,fixture:label,initial,actual:structuredClone(current.state),requests:structuredClone(current.requests),summary:result}
        records.push(saved)
        await fs.writeFile(path.join(output,`${label}-${browser.name}-${repeat}.json`),JSON.stringify(saved,null,2),{flag:'wx'})
        assert.equal(result.interruption,undefined,JSON.stringify(result))
        assert.equal(result.reportError,undefined,JSON.stringify(result))
        assert.equal(result.passed,1,JSON.stringify(result));assert.equal(result.failed,0)
        assert.deepEqual(current.state,{value});assert.deepEqual(current.requests,[{method:'POST',url:'/saved',body:{value},response:{status:200,body:{value}}}])
        const bytes=await fs.readFile(path.join(result.report.directory,'evidence.json')),raw=JSON.parse(bytes)
        const provenance=JSON.parse(await fs.readFile(path.join(result.report.directory,'replay-provenance.json')))
        verifyReplayArchive(raw,bytes,provenance)
        assert.equal(provenance.sources[0].originalSha256,createHash('sha256').update(source).digest('hex'))
        captures.push({raw,provenance,initial,actual:saved.actual,requests:saved.requests})
      }
      const [a,b]=captures,audit=compareReplay(a.raw,b.raw,a.provenance,b.provenance)
      audits.push({fixture:label,browser:browser.name,...audit,fixtureResetVerified:true,requestAndFinalValueMatch:true})
      await fs.writeFile(path.join(output,`${label}-${browser.name}-audit.json`),JSON.stringify(audits.at(-1),null,2),{flag:'wx'})
      assert.equal(audit.status,'MATCHED',JSON.stringify(audit))
      assert.deepEqual(a.initial,b.initial);assert.deepEqual(a.actual,b.actual);assert.deepEqual(a.requests,b.requests)
      assert.equal(audit.verified,false,'fixture scope must not become an arbitrary-project exact replay claim')
      console.log(`PASS ${label} ${browser.name}: two independent runs, matching trace, POST/response and persistent final value`)
    }
    assert.equal(await fs.readFile(path.join(project,spec),'utf8'),source)
  }
  await fs.writeFile(path.join(output,'summary.json'),JSON.stringify({scope:'2 independent local fixture projects; not business-project coverage',runs:records.length,passed:records.reduce((n,r)=>n+r.summary.passed,0),audits},null,2),{flag:'wx'})
  console.log(`Evidence retained: ${output}`)
} finally {
  server.closeAllConnections();await new Promise(resolve=>server.close(resolve))
}
