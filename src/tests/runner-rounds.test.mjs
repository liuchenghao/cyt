import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readRounds, runRounds } from '../runner-rounds.js'

const passed = {passed:1,failed:0,cancelled:false,tests:[{name:'case',status:'passed'}]}
const callbacks = {shouldStop:()=>false,onStart:()=>{},onComplete:()=>{}}

test('round count defaults can be validated as bounded positive integers', () => {
  assert.equal(readRounds('1'),1)
  assert.equal(readRounds(100),100)
  for (const value of ['',0,101,1.5,'bad',true,null,Infinity]) assert.throws(()=>readRounds(value),/1 到 100/)
})

test('rounds run sequentially with unique IDs and aggregate failures instead of stopping early', async () => {
  const requests = []
  let active = 0
  let maxActive = 0
  const request = {project:'/project',specs:['a.cy.js'],overrides:{'a.cy.js':'source'}}
  const result = await runRounds({rounds:3,request,...callbacks,run:async value => {
    requests.push(value); active++; maxActive=Math.max(maxActive,active)
    await Promise.resolve(); active--
    return requests.length === 2 ? {...passed,passed:0,failed:1,tests:[{name:'case',status:'failed',error:'real failure'}]} : passed
  }})
  assert.equal(maxActive,1)
  assert.equal(requests.length,3)
  assert.equal(new Set(requests.map(request=>request.runId)).size,3)
  assert.equal(result.summary.passed,2)
  assert.equal(result.summary.failed,1)
  assert.deepEqual(result.summary.tests.map(test=>test.round),[1,2,3])
  assert.equal(result.completed,3)
  assert.equal(result.summary.cancelled,false)
  assert.equal(request.runId,undefined)
})

test('a stop at a round boundary prevents the next round, even if the last result passed', async () => {
  let stop = false
  let calls = 0
  const result = await runRounds({rounds:5,request:{},...callbacks,shouldStop:()=>stop,
    onComplete:()=>{stop=true},run:async()=>{calls++;return passed}})
  assert.equal(calls,1)
  assert.equal(result.completed,1)
  assert.equal(result.summary.passed,1)
  assert.equal(result.summary.cancelled,true)
})

test('a pending round start can be stopped before any browser run launches', async () => {
  let stop = false
  let release
  let calls = 0
  const ready = new Promise(resolve => { release = resolve })
  const running = runRounds({rounds:2,request:{},...callbacks,shouldStop:()=>stop,onStart:()=>ready,run:async()=>{calls++;return passed}})
  await Promise.resolve()
  assert.equal(calls,0)
  stop=true;release()
  const result = await running
  assert.equal(result.summary.cancelled,true)
  assert.equal(result.completed,0)
  assert.equal(calls,0)
})

test('backend cancellation and stopped transport failures do not start another round', async () => {
  let calls = 0
  const cancelled = await runRounds({rounds:3,request:{},...callbacks,run:async()=>{calls++;return {...passed,cancelled:true}}})
  assert.equal(calls,1)
  assert.equal(cancelled.completed,0)
  assert.equal(cancelled.summary.cancelled,true)
  let stop = false
  const interrupted = await runRounds({rounds:3,request:{},...callbacks,shouldStop:()=>stop,run:async()=>{stop=true;throw new Error('browser stopped')}})
  assert.equal(interrupted.summary.cancelled,true)
  assert.equal(interrupted.interrupted,true)
  const failure = await runRounds({rounds:3,request:{},...callbacks,run:async()=>{throw new Error('real transport error')}})
  assert.equal(failure.interrupted,true)
  assert.match(failure.interruption,/第 1 轮运行中断/)
  assert.equal(failure.completed,0)
})

test('interruption preserves prior round reports for post-round review and prevents further execution',async()=>{
  let calls=0
  const result=await runRounds({rounds:3,request:{},...callbacks,run:async()=>{
    calls++
    return calls===1 ? {...passed,report:{reportId:'round-1'}} : {...passed,interruption:'browser disconnected',report:{reportId:'round-2'}}
  }})
  assert.equal(calls,2)
  assert.equal(result.completed,1)
  assert.equal(result.interrupted,true)
  assert.match(result.interruption,/第 2 轮.*browser disconnected/)
  assert.equal(result.summary.passed,2)
  assert.deepEqual(result.reportIds,['round-1','round-2'])
})

test('additional runs continue round ordinals and reject exceeding the session limit before execution',async()=>{
  const requests=[]
  const result=await runRounds({rounds:2,startRound:4,request:{},...callbacks,run:async request=>{requests.push(request);return passed}})
  assert.deepEqual(requests.map(request=>request.round),[4,5])
  assert.deepEqual(result.summary.tests.map(test=>test.round),[4,5])
  assert.equal(result.completed,2)
  await assert.rejects(runRounds({rounds:2,startRound:100,request:{},...callbacks,run:async()=>{throw new Error('must not run')}}),/100 轮/)
})

test('each round waits for its asynchronous review, and stop during review prevents the next execution',async()=>{
  let release
  const order=[],ready=new Promise(resolve=>{release=resolve})
  let stop=false
  const run=runRounds({rounds:2,request:{},...callbacks,shouldStop:()=>stop,
    run:async request=>{order.push(`run-${request.round}`);return passed},
    onComplete:async({round})=>{order.push(`review-${round}`);await ready;order.push(`review-done-${round}`)}})
  for(let count=0;count<10&&!order.includes('review-1');count++)await Promise.resolve()
  assert.deepEqual(order,['run-1','review-1'])
  stop=true;release()
  const result=await run
  assert.deepEqual(order,['run-1','review-1','review-done-1'])
  assert.equal(result.summary.cancelled,true)
  assert.equal(result.completed,1)
})
