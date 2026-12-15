import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GeneratedProjectStore } from './projects.mjs'
import { AiController } from './controller.mjs'

const spec = 'cypress/e2e/home.cy.js'
const source = "it('home', () => cy.get('h1').should('exist'))"
const draft = { projectName: 'edited batch', summary: 'original summary', files: [{path:spec,content:source},{path:'cypress/e2e/other.cy.js',content:source}] }

test('editing issues a new project ID, preserves provenance/config/other files and saves only the updated version', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cypress-project-edit-'))
  t.after(() => fs.rmSync(directory, {recursive:true,force:true}))
  const store = new GeneratedProjectStore()
  const original = store.add(JSON.stringify(draft), {baseUrl:'https://example.test',source:'link'})
  const updated = store.update({projectId:original.projectId,files:[{path:spec,content:source.replace("'home'", "'edited home'")}]})
  assert.notEqual(updated.projectId, original.projectId)
  assert.equal(updated.summary, original.summary)
  assert.equal(updated.baseUrl, original.baseUrl)
  assert.deepEqual(updated.files[0], original.files[0])
  assert.deepEqual(updated.files[2], original.files[2])
  assert.equal(original.files[1].content, source)
  assert.throws(() => store.save({projectId:original.projectId,destination:directory,projectName:'stale'}), /不存在/)
  const saved = store.save({projectId:updated.projectId,destination:directory,projectName:'updated'})
  assert.equal(fs.readFileSync(path.join(saved.projectPath,spec),'utf8'), updated.files[1].content)
  assert.throws(() => store.update({projectId:updated.projectId,files:[{path:spec,content:source}]}), /不存在|已保存/)
})

test('unsafe edits cannot change paths/config, duplicate files, inject NUL or exceed byte limits; failures preserve the old draft', () => {
  const store = new GeneratedProjectStore()
  const original = store.add(JSON.stringify(draft))
  for (const files of [null, [], [{path:'cypress.config.js',content:'throw 1'}], [{path:'../outside.cy.js',content:source}],
    [{path:'cypress/e2e/new.cy.js',content:source}], [{path:spec,content:source},{path:spec,content:source}],
    [{path:spec,content:''}], [{path:spec,content:'\0'}], [{path:spec,content:'中'.repeat(400000)}]]) {
    assert.throws(() => store.update({projectId:original.projectId,files}))
    assert.equal(store.projects.get(original.projectId), original)
  }
})

test('edited project totals are bounded even when each individual file is allowed', () => {
  const store = new GeneratedProjectStore()
  const original = store.add(JSON.stringify({...draft,files:[
    {path:spec,content:'x'.repeat(700000)}, {path:'cypress/e2e/second.cy.js',content:'x'.repeat(700000)},
    {path:'cypress/e2e/third.cy.js',content:'x'.repeat(500000)},
  ]}))
  assert.throws(() => store.update({projectId:original.projectId,files:[{path:'cypress/e2e/third.cy.js',content:'x'.repeat(900000)}]}), /2 MiB/)
  assert.equal(store.projects.get(original.projectId),original)
})

test('project update is a local draft operation and never calls the AI model', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cypress-project-edit-controller-'))
  t.after(() => fs.rmSync(home,{recursive:true,force:true}))
  const controller = new AiController({home,createSession:async () => {throw new Error('must not call a model')}})
  const original = controller.projects.add(JSON.stringify(draft))
  const result = await controller.dispatch('ai_project_update',{projectId:original.projectId,files:[{path:spec,content:source + '\n'}]})
  assert.equal(result.files[1].content, source + '\n')
  assert.notEqual(result.projectId, original.projectId)
})
