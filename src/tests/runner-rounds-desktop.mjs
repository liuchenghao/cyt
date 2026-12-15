import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { runRounds } from '../runner-rounds.js'

// Requires the current desktop app; no model requests and no user project changes.
const project = await mkdtemp(path.join(tmpdir(),'cypress-rounds-desktop-'))
const spec = 'cypress/e2e/rounds.cy.js'
const source = "describe('rounds',()=>{it('passes',()=>{cy.visit('/');cy.get('h1').should('have.text','Round page')});it('fails',()=>{cy.viewport(0,100)})})"
const server = http.createServer((_,response)=>{response.writeHead(200,{'content-type':'text/html'});response.end('<!doctype html><html><body><h1>Round page</h1></body></html>')})
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
const events = []
const controller = new AbortController()
let reading
async function call(request) {
  const response = await fetch('http://127.0.0.1:14721/call',{method:'POST',headers:{origin:'http://localhost:14720','content-type':'application/json'},
    body:JSON.stringify({command:'run_specs',args:{request}}),signal:AbortSignal.timeout(90000)})
  const result = await response.json()
  if (!result.ok) throw new Error(result.error)
  return result.data
}
try {
  await mkdir(path.join(project,'cypress/e2e'),{recursive:true})
  await writeFile(path.join(project,'cypress.config.js'),`export default {e2e:{baseUrl:'http://127.0.0.1:${server.address().port}',supportFile:false}}`)
  await writeFile(path.join(project,spec),source)
  const response = await fetch('http://127.0.0.1:14721/events',{headers:{origin:'http://localhost:14720'},signal:controller.signal})
  const reader = response.body.getReader()
  reading = (async()=>{
    let pending = ''
    const decoder = new TextDecoder()
    while (true) {
      const {value,done}=await reader.read(); if(done)break
      pending += decoder.decode(value,{stream:true})
      let split
      while ((split=pending.indexOf('\n\n'))>=0) {
        const block=pending.slice(0,split);pending=pending.slice(split+2)
        const line=block.split('\n').find(line=>line.startsWith('data: '))
        if(line) events.push(JSON.parse(line.slice(6)))
      }
    }
  })().catch(error=>{if(!controller.signal.aborted)throw error})
  const request={project,specs:[spec],browser:'webview://tauri',headless:true,keepOpen:false}
  const ids=[]
  const result=await runRounds({rounds:3,request,run:call,shouldStop:()=>false,onStart:({runId})=>ids.push(runId),onComplete:()=>{}})
  assert.equal(result.summary.passed,3,JSON.stringify(result.summary))
  assert.equal(result.summary.failed,3)
  assert.equal(result.completed,3)
  await new Promise(resolve=>setTimeout(resolve,100))
  for(const id of ids){
    const tests=events.filter(event=>event.runId===id&&event.phase==='test')
    assert.ok(tests.some(event=>event.status==='passed'),`missing passed event for ${id}`)
    assert.ok(tests.some(event=>event.status==='failed'),`missing failed event for ${id}`)
  }
  assert.equal(new Set(ids).size,3)
  let stop=false
  let calls=0
  const stopped=await runRounds({rounds:3,request,run:value=>{calls++;return call(value)},shouldStop:()=>stop,onStart:()=>{},onComplete:()=>{stop=true}})
  assert.equal(calls,1)
  assert.equal(stopped.summary.cancelled,true)
  assert.equal(stopped.completed,1)
  assert.equal(await readFile(path.join(project,spec),'utf8'),source)
  console.log('PASS: real WebView 3 sequential rounds → 3 passed/3 expected failures → correlated runId events; stopping at boundary prevents next round; source unchanged')
} finally {
  controller.abort()
  if(reading)await reading.catch(()=>{})
  server.closeAllConnections()
  await new Promise(resolve=>server.close(resolve))
  await rm(project,{recursive:true,force:true})
}
