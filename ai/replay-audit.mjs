import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const hash = value => sha256(JSON.stringify(value))
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

// Hash the archived, redacted bytes. Source digests supplied by the host describe
// the original bytes; snapshot digests describe what a reviewer can actually read.
export function replayProvenance(raw, bytes) {
  const e = raw.evidence || {}
  return { version: 1, runId: raw.runId, evidenceSha256: sha256(bytes),
    sources: (e.specs || []).map(s => ({ path: s.path, originalSha256: s.sha256 || null,
      snapshotSha256: sha256(s.content || ''), overridden: Boolean(s.overridden) })),
    environment: e.provenance || null,
    scope: '脱敏归档完整性与已记录执行比较；不证明后端、身份或初始状态已恢复',
    exactReplay: 'UNVERIFIED' }
}

function inspect(raw, provenance) {
  const missing = []
  const e = raw?.evidence, s = raw?.summary
  if (!e || !s || !Array.isArray(s.tests) || !s.tests.length) return ['缺少原始摘要或非空用例清单']
  if (e.truncated || raw.interruption || s.interruption || s.cancelled) missing.push('截断、中断或停止')
  if (e.sourceStability?.verified !== true || e.sourceStability?.changed?.length) missing.push('缺少运行前后源码与配置一致性核验')
  if (!e.request || e.request.untilCommand > 0) missing.push('缺少完整运行参数或仅定点运行')
  if (!e.specs?.length || new Set(e.specs.map(v => v.path)).size !== e.specs.length
    || e.specs.some(v => typeof v.content !== 'string' || !digest(v.sha256))
    || s.tests.some(t => !e.specs.some(v => v.path === t.spec))) missing.push('缺少唯一源码快照及原始指纹')
  if (!provenance || provenance.version !== 1 || !digest(provenance.evidenceSha256)) missing.push('缺少归档指纹')
  const p = e.provenance
  if (!p?.platform || !p.arch || !digest(p.artifact?.sha256) || !p.runnerVersion
    || !p.browser?.path || !p.browser?.version || p.config && !digest(p.config.sha256)) missing.push('缺少环境、运行器或配置指纹')
  if (e.request?.engine === 'cypress') missing.push('官方 Cypress 证据不含逐命令轨迹')
  const events = e.events
  if (!Array.isArray(events) || !events.length) return [...missing, '缺少原始事件']
  const identity = t => JSON.stringify([t.spec, t.name ?? t.test])
  if (new Set(s.tests.map(identity)).size !== s.tests.length) missing.push('重复用例身份')
  if (s.passed !== s.tests.filter(t => t.status === 'passed').length || s.failed !== s.tests.filter(t => t.status === 'failed').length) missing.push('摘要计数不一致')
  for (const t of s.tests) {
    if (!['passed', 'failed'].includes(t.status) || !t.attempts?.length
      || t.flaky !== (t.status === 'passed' && t.attempts.length > 1)) { missing.push('缺少完整逐次结果'); continue }
    for (const [i, attempt] of t.attempts.entries()) {
      const terminals = events.filter(e => e.phase === 'test' && ['passed','failed','cancelled','pending'].includes(e.status)
        && identity(e) === identity(t) && e.attempt === i + 1)
      if (attempt.attempt !== i + 1 || terminals.length !== 1 || terminals[0].status !== attempt.status
        || (attempt.status === 'failed' && terminals[0].detail !== attempt.error)
        || attempt.status !== (i === t.attempts.length - 1 ? t.status : 'failed')
        || i === t.attempts.length - 1 && (attempt.error ?? null) !== (t.error ?? null)) missing.push('逐次终态与事件不一致')
    }
  }
  const commands = new Map(), seenCommands = new Set()
  for (const ev of events.filter(e => e.phase === 'command')) {
    const key = JSON.stringify([ev.id, ev.attempt, ev.spec, ev.test])
    const start = commands.get(key)
    if (ev.status === 'running') {
      if (seenCommands.has(key)) missing.push('重复命令起点')
      seenCommands.add(key)
      commands.set(key, ev)
    } else {
      if (!start || start.command !== ev.command || !['passed','failed'].includes(ev.status)) missing.push('命令缺少唯一匹配起点')
      commands.delete(key)
    }
  }
  if (commands.size) missing.push('命令缺少终态')
  const terminals = events.filter(e => e.phase === 'test' && ['passed','failed','cancelled','pending'].includes(e.status))
  if (terminals.length !== s.tests.reduce((n,t) => n + (t.attempts?.length || 0),0)) missing.push('额外或缺失用例终态')
  for (const terminal of terminals) {
    const start=events.filter(e => e.phase === 'test' && e.status === 'running' && identity(e) === identity(terminal) && e.attempt === terminal.attempt)
    if (start.length !== 1 || events.indexOf(start[0]) >= events.indexOf(terminal)) missing.push('用例缺少有序唯一起点')
  }
  return [...new Set(missing)]
}

const request = raw => {
  const { runId, round, ...rest } = raw.evidence?.request || {}
  return rest
}
const trace = raw => (raw.evidence?.events || []).map(({ receivedAt, runId, ...event }) => event)

// This operation never launches a browser, restores fixtures, or repeats side effects.
export function compareReplay(left, right, leftProvenance, rightProvenance) {
  const checks = [
    ['源码与覆盖版本', leftProvenance?.sources, rightProvenance?.sources],
    ['配置与浏览器环境', left.evidence?.provenance, right.evidence?.provenance],
    ['运行参数与顺序', request(left), request(right)],
    ['隔离与重试配置', [left.evidence?.testIsolation,left.evidence?.retries], [right.evidence?.testIsolation,right.evidence?.retries]],
    ['原始命令与观测轨迹', trace(left), trace(right)],
    ['逐条结果与尝试', left.summary, right.summary],
  ].map(([name,a,b]) => ({name, matches:isDeepStrictEqual(a,b), leftSha256:hash(a ?? null), rightSha256:hash(b ?? null)}))
  const missing = [...inspect(left,leftProvenance).map(s => `基线：${s}`), ...inspect(right,rightProvenance).map(s => `重放：${s}`)]
  if (leftProvenance?.evidenceSha256 === rightProvenance?.evidenceSha256 || left.runId && left.runId === right.runId) missing.push('不能将同一份记录作为独立重放')
  return {version:1, status:missing.length ? 'INCOMPLETE' : checks.every(c => c.matches) ? 'MATCHED' : 'DIFFERENT',
    verified:false, exactReplay:'UNVERIFIED', checks, missing,
    reason:'MATCHED 仅表示已记录的执行一致；身份、输入数据、完整请求和初始夹具恢复仍需独立证据。未执行重放或自动添加轮次。'}
}

export function verifyReplayArchive(raw, bytes, provenance) {
  if (!isDeepStrictEqual(replayProvenance(raw,bytes),provenance)) throw new Error('归档证据或重放指纹已改变')
}
