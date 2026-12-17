import test from 'node:test'
import assert from 'node:assert/strict'
import { paginateLogs } from './log-pagination.mjs'
import { fixture } from './feedback-test-fixtures.mjs'
import { sha256 } from './feedback-safety.mjs'

function dates(store) {
  let tick=0
  store.now=()=>new Date(Date.UTC(2030,0,1,0,0,tick++))
}

test('log pagination returns newest-first disjoint pages, clamps deleted pages and handles empty history',()=>{
  const records=Array.from({length:45},(_,id)=>({id}))
  const first=paginateLogs(records,{page:1,pageSize:20})
  const middle=paginateLogs(records,{page:2,pageSize:20})
  const last=paginateLogs(records,{page:99,pageSize:20})
  assert.deepEqual(first.items.map(item=>item.id),Array.from({length:20},(_,n)=>44-n))
  assert.deepEqual(middle.items.map(item=>item.id),Array.from({length:20},(_,n)=>24-n))
  assert.deepEqual(last.items.map(item=>item.id),[4,3,2,1,0])
  assert.equal(new Set([...first.items,...middle.items,...last.items].map(item=>item.id)).size,45)
  assert.deepEqual({...last,items:[]},{items:[],total:45,page:3,pageSize:20,totalPages:3})
  assert.deepEqual(paginateLogs([]),{items:[],total:0,page:1,pageSize:20,totalPages:1})
  for(const args of [{page:0},{page:-1},{page:1.5},{page:'1'},{page:100001},{pageSize:0},{pageSize:101},{pageSize:'20'}])assert.throws(()=>paginateLogs(records,args),/页码/)
})

test('operation pagination preserves legacy limit results and applies credential masking to each page',async t=>{
  const f=fixture(t,{apiKey:'private-pagination-key'});dates(f.runtime.store)
  for(let n=1;n<=25;n++)await f.runtime.dispatch('ai_operation_record',{action:'ai_adjust',status:'completed',summary:`record ${n} private-pagination-key`})
  const legacy=await f.runtime.dispatch('ai_operation_list',{limit:2})
  assert.deepEqual(legacy.operations.map(item=>item.id),['operation-00000024','operation-00000025'])
  const first=await f.runtime.dispatch('ai_operation_list',{page:1,pageSize:20})
  assert.equal(first.total,25);assert.equal(first.totalPages,2)
  assert.equal(first.operations[0].id,'operation-00000025')
  const next=await f.runtime.dispatch('ai_operation_list',{page:2,pageSize:20})
  assert.deepEqual(next.operations.map(item=>item.id),['operation-00000005','operation-00000004','operation-00000003','operation-00000002','operation-00000001'])
  assert.equal(JSON.stringify(first).includes('private-pagination-key'),false)
  await assert.rejects(f.runtime.dispatch('ai_operation_list',{limit:10,page:1}),/limit/)
  await assert.rejects(f.runtime.dispatch('ai_operation_list',{page:1,code:'not accepted'}),/unsupported/)
})

test('feedback and update history paginate independently and return only masked metadata, never stored source or backups',async t=>{
  const f=fixture(t,{apiKey:'private-pagination-key'});const store=f.runtime.store;dates(store)
  const ids=[]
  for(let n=1;n<=23;n++)ids.push((await f.runtime.dispatch('ai_feedback_create',{title:`Feedback ${n}`,text:'needs repair private-pagination-key'})).id)
  const body='private-source-content'
  for(const id of ids) {
    const repair=store.queue([id],f.runtime.repair.rootHash,'manual')
    store.updateRepair(repair.id,{state:'proposed',summary:'Ready for review private-pagination-key',files:[{path:'src/ui.js',original:body,updated:body+' changed',originalSha256:sha256(body),updatedSha256:sha256(body+' changed')}]})
  }
  const feedback=await f.runtime.dispatch('ai_feedback_history',{kind:'feedback',page:2,pageSize:20})
  assert.equal(feedback.total,23)
  assert.deepEqual(feedback.entries.map(item=>item.title),['Feedback 3','Feedback 2','Feedback 1'])
  const latest=store.state.repairs[0]
  store.updateRepair(latest.id,{state:'applied'})
  const updates=await f.runtime.dispatch('ai_feedback_history',{kind:'updates',page:1,pageSize:20})
  assert.equal(updates.total,23)
  assert.equal(updates.entries[0].id,latest.id)
  assert.equal(updates.entries[0].state,'applied')
  assert.equal(updates.entries[1].state,'proposed')
  assert.deepEqual(updates.entries[0].files,['src/ui.js'])
  for(const value of [feedback,updates]) {
    assert.equal(JSON.stringify(value).includes('private-pagination-key'),false)
    assert.equal(JSON.stringify(value).includes('private-source-content'),false)
    assert.equal(JSON.stringify(value).includes('originalSha256'),false)
    assert.equal(JSON.stringify(value).includes('backups'),false)
  }
  await assert.rejects(f.runtime.dispatch('ai_feedback_history',{kind:'unknown'}),/类型/)
  await assert.rejects(f.runtime.dispatch('ai_feedback_history',{kind:'updates',page:0}),/页码/)
  await assert.rejects(f.runtime.dispatch('ai_feedback_history',{kind:'feedback',project:'/untrusted'}),/unsupported/)
})
