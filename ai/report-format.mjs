export const statusLabels = {passed:'通过',failed:'失败',pinned:'定点未完成',cancelled:'已停止',pending:'未执行',skipped:'跳过'}
const html = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]))
const md = value => html(value).replaceAll('|','\\|').replaceAll('`','\\`').replace(/\r?\n/g,'<br>')
export const redactReportText = (value, secret='') => (secret ? String(value ?? '').replaceAll(secret,'<REDACTED>') : String(value ?? ''))
  .replace(/(\b(?:password|passwd|api[_-]?key|access[_-]?token|authorization)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,;]*)/gi,'$1"<REDACTED>"')
  .replace(/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+\/=-]+/gi,'$1<REDACTED>')

export function formatReport({project,summary,runId='',browser='',durationMs=0,startedAt=Date.now(),untilCommand=0,requestedRounds=1,completedRounds=1,incomplete=false,baseUrl='',overriddenSpecs=[],round=1,interruption=null}, secret='') {
  const status = incomplete ? '批次未完成' : summary.cancelled ? '已停止' : summary.failed ? '失败' : summary.tests.some(test=>test.status==='pinned') ? '定点未完成' : summary.passed ? (summary.tests.some(test=>['pending','skipped'].includes(test.status)) ? '部分通过（含未执行/跳过）' : '通过') : '无完整结果'
  const createdAt = new Date().toISOString()
  const start = new Date(Number(startedAt)).toISOString()
  const duration = Number.isFinite(durationMs) && durationMs >= 0 ? Math.round(durationMs) : 0
  const root = redactReportText(project,secret)
  runId=redactReportText(runId,secret); browser=redactReportText(browser,secret)
  const page=redactReportText(baseUrl,secret)
  const overlays=Array.isArray(overriddenSpecs)?overriddenSpecs.map(value=>redactReportText(value,secret)).join(', '):''
  const interruptionText = redactReportText(interruption,secret).slice(0,16000)
  const tests = summary.tests.map(test=>{
    const details = test.attempts?.length>1 ? test.attempts.map(item=>
      `第 ${item.attempt} 次：${statusLabels[item.status] || '未知'}${item.error ? ' · '+redactReportText(item.error,secret).slice(0,4000) : ''}`
    ).join('\n') : redactReportText(test.error,secret).slice(0,4000)
    const label = test.flaky ? '重试后通过（不稳定）' : statusLabels[test.status] || '未知'
    return {name:redactReportText(test.name,secret),spec:redactReportText(test.spec,secret),round:test.round,label,details}
  })
  const rows = tests.map((test,index)=>`| ${index+1} | ${test.round || round} | ${md(test.spec)} | ${md(test.name)} | ${test.label} | ${md(test.details)} |`)
  const markdown = ['# 测试执行报告','',`- 项目：${md(root)}`,`- 运行 ID：${md(runId)}`,`- 开始：${start}`,`- 报告生成：${createdAt}`,`- 用时：${duration} ms`,`- 浏览器：${md(browser)}`,`- 启动页面：${md(page || '使用项目配置')}`,`- 会话覆盖规格：${md(overlays || '无')}`,
    `- 总体状态：${status}`,`- 通过：${summary.passed}`,`- 失败：${summary.failed}`,`- 已完成轮次：${completedRounds} / ${requestedRounds}（仅本报告收录的完整执行）`,`- 执行方式：${untilCommand>0 ? `定点执行到第 ${untilCommand} 步（不等于完整用例通过）` : '完整用例执行'}`,
    ...(interruptionText ? ['', '## 运行中断', '', md(interruptionText)] : []),
    '', '结果直接来自运行器摘要；未执行、跳过或未返回的用例不会被补写为通过。敏感键会遮罩，分享前仍请检查业务断言信息。','',
    '| 序号 | 轮次 | 规格 | 用例 | 状态 | 尝试与错误 |','| --- | --- | --- | --- | --- | --- |',...rows,''].join('\n')
  const table = tests.map((test,index)=>`<tr><td>${index+1}</td><td>${test.round || round}</td><td>${html(test.spec)}</td><td>${html(test.name)}</td><td>${test.label}</td><td><pre>${html(test.details)}</pre></td></tr>`).join('')
  const document = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>测试执行报告</title><style>body{font:14px/1.6 system-ui,sans-serif;margin:24px;color:#253040}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccd3df;padding:8px;text-align:left;vertical-align:top}pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:0}.counts{padding:12px;background:#eef3f9}</style></head><body><h1>测试执行报告</h1><p>项目：${html(root)}</p><p>运行 ID：${html(runId)} · 浏览器：${html(browser)}</p><p>启动页面：${html(page || '使用项目配置')} · 会话覆盖规格：${html(overlays || '无')}</p><p>开始：${html(start)} · 用时：${duration} ms</p><div class="counts">状态：${status} · 通过 ${summary.passed} · 失败 ${summary.failed} · 轮次 ${completedRounds}/${requestedRounds}</div><p>${untilCommand>0 ? `定点执行到第 ${untilCommand} 步，未完成用例不计为通过。` : '执行结果直接来自运行器，不补写未执行用例。'}</p>${interruptionText ? `<h2>运行中断</h2><pre>${html(interruptionText)}</pre>` : ''}<table><thead><tr><th>序号</th><th>轮次</th><th>规格</th><th>用例</th><th>状态</th><th>尝试与错误</th></tr></thead><tbody>${table}</tbody></table></body></html>`
  return {markdown,document,createdAt,duration}
}
