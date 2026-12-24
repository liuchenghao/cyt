export function readRounds(value) {
  const count = Number(value)
  if ((typeof value !== 'string' && typeof value !== 'number') || !Number.isInteger(count) || count < 1 || count > 100) {
    throw new Error('测试轮次必须是 1 到 100 的整数。')
  }
  return count
}

export function runRequestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function runRounds({ rounds, startRound=1, request, run, shouldStop, onStart, onComplete }) {
  const count = readRounds(rounds)
  if(!Number.isInteger(startRound)||startRound<1||startRound+count-1>100)throw new Error('当前会话最多保留 100 轮，请重置后开始新的轮次。')
  const summary = { passed: 0, failed: 0, cancelled: false, tests: [] }
  const batchId = runRequestId()
  let completed = 0
  let interrupted = false
  const reportIds=[]
  const reportErrors=[]
  let lastReport=null
  let interruption=''
  for (let ordinal = 1; ordinal <= count; ordinal++) {
    const round=startRound+ordinal-1
    if (shouldStop()) { summary.cancelled = true; break }
    const runId = `${batchId}-${round}`
    await onStart({ round, count, runId })
    if (shouldStop()) { summary.cancelled = true; break }
    let result
    try { result = await run({ ...request, runId, round }) }
    catch (error) {
      if (shouldStop()) { summary.cancelled = true; interrupted = true; break }
      interrupted = true
      interruption = `第 ${round} 轮运行中断：${error}`
      break
    }
    if(result.report?.reportId) {reportIds.push(result.report.reportId);lastReport=result.report}
    if(result.reportError)reportErrors.push(`第 ${round} 轮：${result.reportError}`)
    summary.passed += result.passed
    summary.failed += result.failed
    summary.tests.push(...(result.tests || []).map(test => ({ ...test, round })))
    if (!result.cancelled && !result.interruption) completed++
    summary.cancelled = Boolean(result.cancelled || shouldStop())
    await onComplete({ round, count, result, summary: { ...summary, tests: [...summary.tests] } })
    summary.cancelled ||= shouldStop()
    if (result.interruption) { interrupted = true; interruption = `第 ${round} 轮运行中断：${result.interruption}`; break }
    if (summary.cancelled) break
  }
  return { summary, completed, count, interrupted, interruption, reportIds, reportErrors, lastReport }
}
