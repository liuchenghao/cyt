import test from 'node:test'
import assert from 'node:assert/strict'
import { scheduleRequestTimeout } from './request-timer.mjs'

const CHUNK = 2147483647

test('long request deadlines are rearmed in bounded chunks, never clamped to an immediate timeout',t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']})
  let called=0
  const stop=scheduleRequestTimeout(()=>called++,CHUNK*2+1234)
  t.mock.timers.tick(1);assert.equal(called,0)
  t.mock.timers.tick(CHUNK-1);assert.equal(called,0)
  t.mock.timers.tick(CHUNK);assert.equal(called,0)
  t.mock.timers.tick(1233);assert.equal(called,0)
  t.mock.timers.tick(1);assert.equal(called,1)
  t.mock.timers.tick(CHUNK);assert.equal(called,1)
  stop()
})

test('cancelling long and ordinary request deadlines prevents all later callbacks',t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']})
  let called=0
  for(const duration of [20,CHUNK*3,Number.MAX_SAFE_INTEGER*1000]) {
    const stop=scheduleRequestTimeout(()=>called++,duration)
    t.mock.timers.tick(Math.min(duration-1,CHUNK))
    assert.equal(called,0)
    stop();stop()
    t.mock.timers.tick(CHUNK*4)
    assert.equal(called,0)
  }
})

test('invalid timer durations are rejected without creating an immediate timer',()=>{
  for(const value of [0,-1,NaN,Infinity])assert.throws(()=>scheduleRequestTimeout(()=>{},value),/计时无效/)
})
