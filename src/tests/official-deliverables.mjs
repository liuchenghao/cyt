import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { GeneratedProjectStore } from '../../ai/projects.mjs'

// Real official Cypress, local page only; the failing test is deliberate verification data.
const temporary=await mkdtemp(path.join(tmpdir(),'cypress-official-deliverables-'))
const server=http.createServer((_,response)=>{response.writeHead(200,{'content-type':'text/html'});response.end('<!doctype html><html><body><h1>Home</h1></body></html>')})
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
const url=`http://127.0.0.1:${server.address().port}`
try {
  const spec='cypress/e2e/page.cy.js'
  const content="describe('official',()=>{it('passes',()=>{cy.visit('/');cy.get('h1').should('have.text','Home')});it('fails',()=>{cy.visit('/');cy.get('h1').should('have.text','Deliberately missing')})})"
  const store=new GeneratedProjectStore()
  const draft=store.add(JSON.stringify({projectName:'official',summary:'test fixture',files:[{path:spec,content}]}),{baseUrl:url})
  store.build({projectId:draft.projectId,design:[{path:spec,cases:['passes','fails'].map(name=>({title:`official / ${name}`,phases:[{name:'test',steps:['visit "/"','get "h1"',`should "have.text", "${name==='passes'?'Home':'Deliberately missing'}"`]}]}))}]})
  const saved=store.save({projectId:draft.projectId,destination:temporary,projectName:'project'})
  let output='',errorOutput='',code=0
  try {
    const result=await promisify(execFile)('cypress',['run','--project',saved.projectPath,'--browser','electron','--headless','--config','video=false,screenshotOnRunFailure=false'],{timeout:120000,maxBuffer:2*1024*1024})
    output=result.stdout;errorOutput=result.stderr
  }catch(error){output=error.stdout || '';errorOutput=error.stderr || '';code=error.code}
  assert.equal(code,1,output+errorOutput)
  assert.match(output,/1 passing/)
  assert.match(output,/1 failing/)
  assert.doesNotMatch(output+errorOutput,/does not contain a default supportFile|reporting.mjs.*not found/)
  for(const file of ['测试用例.md','项目流程.md','项目流程.png','业务流程与测试点.xmind'])assert.ok((await readFile(path.join(saved.projectPath,'docs',file))).length>0)
  const reports=await readdir(path.join(saved.projectPath,'reports'))
  assert.ok(reports.length>=1,'Cypress after-run hooks must actually persist reports')
  const latest=reports.sort().at(-1)
  const markdown=await readFile(path.join(saved.projectPath,'reports',latest,'report.md'),'utf8')
  const html=await readFile(path.join(saved.projectPath,'reports',latest,'report.html'),'utf8')
  assert.match(markdown,/通过：1/)
  assert.match(markdown,/失败：1/)
  assert.match(markdown,/official \/ fails/)
  assert.match(html,/测试执行报告/)
  assert.equal(await readFile(path.join(saved.projectPath,spec),'utf8'),content)
  console.log('PASS: official Cypress 16.3 loads the standalone generated project and writes real MD/HTML reports for 1 passed/1 deliberate failure; case docs/PNG/XMind exist; source unchanged')
}finally{
  server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(temporary,{recursive:true,force:true})
}
