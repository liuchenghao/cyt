import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { SettingsStore } from './settings.mjs'
import { validateConfigPackage } from './config-packages.mjs'
import { AiController } from './controller.mjs'

function fixture(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ttt-unbounded-ai-')))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  return root
}

test('settings and config packages accept values above previous business caps while rejecting imprecise or invalid numbers',t=>{
  const root=fixture(t),store=new SettingsStore(root)
  for(const [maxOutputTokens,requestTimeoutSeconds] of [[163838,3600],[1000000,31536000],[Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER]]) {
    assert.equal(store.save({maxOutputTokens,requestTimeoutSeconds}).maxOutputTokens,maxOutputTokens)
    assert.equal(new SettingsStore(root).read().requestTimeoutSeconds,requestTimeoutSeconds)
    const pkg={format:'ttt.config-package',schemaVersion:1,id:'large-budget',version:'1.0.0',name:'Large budget',settings:{maxOutputTokens}}
    assert.equal(validateConfigPackage(pkg).settings.maxOutputTokens,maxOutputTokens)
  }
  for(const value of [0,-1,NaN,Infinity,1.5,'1000000',Number.MAX_SAFE_INTEGER+1]) {
    assert.throws(()=>store.save({maxOutputTokens:value}),/Token/)
    assert.throws(()=>store.save({requestTimeoutSeconds:value}),/超时/)
  }
})

test('controller honors long configured deadlines rather than silently falling back to 300 seconds',async t=>{
  const controller=new AiController({home:fixture(t)})
  assert.equal(controller.requestTimeout({requestTimeoutSeconds:3600}),3600000)
  assert.equal(controller.requestTimeout({requestTimeoutSeconds:31536000}),31536000000)
  assert.equal(controller.requestTimeout({requestTimeoutSeconds:0}),300000)
  const feedback=controller.getFeedback()
  controller.settings.save({requestTimeoutSeconds:3600})
  assert.equal(controller.getFeedback().timeoutMs,3600000,'feedback must not keep a stale deadline from service startup')
  controller.cancel();await feedback.close()
})

test('real Pi compatible endpoint receives the full configured output allowance without a fabricated context-window clamp',{timeout:15000},async t=>{
  const root=fixture(t),requests=[]
  fs.mkdirSync(path.join(root,'cypress/e2e'),{recursive:true})
  const spec='cypress/e2e/title.cy.js',content='it("title",()=>{cy.get("h1").should("exist")})'
  fs.writeFileSync(path.join(root,spec),content)
  const server=http.createServer((request,response)=>{
    let body='';request.on('data',value=>body+=value);request.on('end',()=>{
      requests.push(JSON.parse(body))
      const text=JSON.stringify({summary:'保留标题断言',specPath:spec,updated:content,pageScript:''})
      response.writeHead(200,{'content-type':'text/event-stream'})
      response.write(`data: ${JSON.stringify({id:'local',choices:[{index:0,delta:{role:'assistant',content:text},finish_reason:null}]})}\n\n`)
      response.end(`data: ${JSON.stringify({id:'local',choices:[{index:0,delta:{},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`)
    })
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.closeAllConnections();server.close()})
  const controller=new AiController({home:path.join(root,'settings')})
  for(const maxTokensField of ['max_tokens','max_completion_tokens']) {
    controller.settings.save({provider:'local-unbounded',model:'local-model',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,maxOutputTokens:1000000,maxTokensField,requestTimeoutSeconds:31536000})
    const result=await controller.dispatch('ai_adjust',{id:maxTokensField,project:root,spec,instruction:'保留断言',skillPath:null})
    assert.equal(result.updated,content)
    assert.equal(requests.at(-1)[maxTokensField],1000000)
  }
  assert.equal(requests.length,2,'no automatic replay')
  assert.equal(fs.readFileSync(path.join(root,spec),'utf8'),content)
})
