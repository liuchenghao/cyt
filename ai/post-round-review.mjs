import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const skillPath = fileURLToPath(new URL('../.agents/skills/setup-test-qa/SKILL.md', import.meta.url))
const jsonFile = (name, value) => ({ name, bytes: Buffer.from(JSON.stringify(value, null, 2) + '\n') })
const cell = value => String(value ?? '').replaceAll('|', '\\|').replace(/[<>]/g, c => c === '<' ? '&lt;' : '&gt;').replace(/\r?\n/g, '<br>')

// A passing command is an execution result, not a captured business final state.
export function finalStateRecords({ summary, round, evidence, evidencePath = 'evidence.json' }) {
  const events = evidence?.events || []
  const assertionIndex = new Map()
  const cases = summary.tests.map((test, index) => ({ test, ref: `${evidencePath}#/summary/tests/${index}`, summaryPresent: true }))
  const caseKeys = new Set(summary.tests.map(test => JSON.stringify([test.spec, test.name])))
  events.forEach((event, ordinal) => {
    if (['command','test'].includes(event.phase) && event.spec && event.test) {
      const key = JSON.stringify([event.spec, event.test])
      if (!caseKeys.has(key)) {
        caseKeys.add(key)
        cases.push({ test: { spec: event.spec, name: event.test, status: summary.cancelled ? 'cancelled' : 'unreported' },
          ref: `${evidencePath}#/evidence/events/${ordinal}`, summaryPresent: false })
      }
    }
    if (event.phase !== 'command' || !['passed','failed','pinned'].includes(event.status) || !/^(?:should|and|then)\b/.test(event.command || '')) return
    const key = JSON.stringify([event.spec, event.test])
    if (!assertionIndex.has(key)) assertionIndex.set(key, [])
    assertionIndex.get(key).push({event, ordinal})
  })
  return cases.flatMap(({test, ref, summaryPresent}, index) => {
    const attempt = test.attempts?.at(-1)?.attempt ?? 1
    const assertions = (assertionIndex.get(JSON.stringify([test.spec, test.name])) || [])
      .filter(({event}) => (event.attempt ?? 1) === attempt)
    const base = { caseId: `RUN-${test.round || round}-${index + 1}`, round: test.round || round, spec: test.spec, test: test.name,
      attempt, executionStatus: test.status, summaryPresent, ruleSource: null, actual: null, verdict: 'UNVERIFIED' }
    return assertions.length ? assertions.map(({ event, ordinal }) => ({ ...base, expected: event.command,
      observation: event.detail || null, assertionStatus: event.status, evidenceRef: `${evidencePath}#/evidence/events/${ordinal}`,
      reason: '保留原始断言及执行状态；运行器未提供实际终态值，不能据此宣称业务规则已验证。' }))
      : [{ ...base, expected: null, observation: test.error || null,
        evidenceRef: ref,
        reason: summaryPresent ? '缺少逐条断言与实际终态值；需对照原始单轮证据补充核验。' : '原始事件中存在此用例，但摘要未返回其结果；保留为停止或未报告，需补充核验。' }]
  })
}

export function postRoundReview({ summary, runId, round, evidence, sourceReports = [], sourceFinalStates, incomplete = false }) {
  const finalStates = sourceFinalStates ?? finalStateRecords({ summary, round, evidence })
  const failures = summary.tests.filter(test => test.status === 'failed').map((test, index) => ({
    id: `FINDING-${index + 1}`, spec: test.spec, test: test.name, round: test.round || round, observed: test.error || '',
    classification: '待归类', status: '待重放', exactReplay: 'UNVERIFIED',
    reason: '一次失败不能区分产品缺陷、用例过时与环境阻塞；恢复相同初始夹具并准确重放后再归类。',
    revision: null, review: '待评审',
  }))
  const unstable = summary.tests.filter(test=>test.flaky).map(test=>({
    spec:test.spec, test:test.name, round:test.round || round, attempts:test.attempts, exactReplay:'UNVERIFIED',
  }))
  const review = {
    version: 1, skill: 'setup-test-qa', phase: 'after-rounds', runId, round, incomplete,
    workflow: ['来源证据', '规则与行为', '测试点', '用例', '评审', '按需执行', '缺陷或修订记录'],
    iteration: ['提炼规则与用例', '评审', '执行并留证', '补充稳定复现的新路径', '再评审'],
    evidence: { path: 'evidence.json', sourceReports, truncated: Boolean(evidence?.truncated || sourceReports.some(report => report.truncated)),
      redaction: '已遮罩凭据；保留脱敏后的原始结构，不以模型摘要代替原始事件。',
      missing: ['初始夹具恢复证明', '逐条终态实际值', '截图与完整请求响应（未采集时）'] },
    exploration: { status: '未执行', records: [], requiredFields: ['observationCommand', 'observed', 'hypothesis', 'nextCommand', 'evidenceRef'] },
    replay: { status: '待核验', verified: false, provenance: 'replay-provenance.json', reason: '重复运行不能证明相同身份、数据与初始状态；可用 verify:replay 比较两份原始报告的指纹和轨迹，未自动重放副作用操作。' },
    finalStates, unstable, findings: failures, newPaths: [], rereview: '新增或修订用例需评审后再纳入用户请求的下一轮',
  }
  const markdown = ['# 测试轮次后复盘（setup-test-qa）', '',
    '仅整理证据和待处理项，不修改产品、不自动应用用例修订、不增加执行轮次。', '',
    `- 流程：${review.workflow.join(' → ')}`, `- 迭代：${review.iteration.join(' → ')}`,
    '- 原始证据：evidence.json；Skill 快照：setup-test-qa-skill.md。敏感字段已脱敏。',
    `- 证据截断：${review.evidence.truncated ? '是；覆盖不完整' : '否'}`,
    '- 探索记录：未执行，保留 observationCommand / observed / hypothesis / nextCommand / evidenceRef。',
    '- 准确重放：待核验；未证明初始状态恢复，不能把重复运行当作准确重放。',
    '- 重放比较：replay-provenance.json 保存脱敏归档、源码和环境指纹；npm run verify:replay -- 基线报告目录 重放报告目录。MATCHED 仅表示已记录执行一致。',
    `- ${review.rereview}`, '', '## 逐条最终状态验证', '',
    '运行器通过数保留原样。没有实际值的项目标记 UNVERIFIED，不能等同于业务规则通过。', '',
    '| 轮次 | 规格 / 用例 | 预期断言 | 实际值 | 判定 | 证据 |', '| --- | --- | --- | --- | --- | --- |',
    ...finalStates.map(item => `| ${item.round} | ${cell(item.spec)} / ${cell(item.test)} | ${cell(item.expected || '待补充')} | 未采集 | UNVERIFIED | ${cell(Array.isArray(item.evidenceRef) ? item.evidenceRef.join(', ') : item.evidenceRef)} |`), '',
    ...unstable.map(item => `- 第 ${item.round} 轮 ${cell(item.test)}：重试后通过（不稳定），共 ${item.attempts.length} 次尝试，需核查首次失败。`),
    '## 缺陷或修订记录', '',
    ...failures.map(item => `- ${item.id}：${cell(item.test)}；${cell(item.observed)}；待重放、归类与评审。`),
    ...(failures.length ? [] : ['没有已记录的失败；这不证明未执行或未核验的路径通过。']), '',
    '## 新路径与再评审', '', '未进行自动探索，没有可声明稳定复现的新路径。后续按证据补充候选用例，评审后按需执行。', '',
    ...sourceReports.map(report => `- 第 ${report.round} 轮原始证据：${cell(report.evidencePath)}`), ''].join('\n')
  return { review, files: [jsonFile('post-round-review.json', review), { name: 'post-round-review.md', bytes: Buffer.from(markdown) },
    { name: 'setup-test-qa-skill.md', bytes: fs.readFileSync(skillPath) }] }
}

export function evidenceFile(value, secret, redact) {
  // Redact string leaves instead of serialized JSON, retaining exact structure and valid JSON.
  const clean = input => typeof input === 'string' ? redact(input, secret)
    : Array.isArray(input) ? input.map(clean)
      : input && typeof input === 'object' ? Object.fromEntries(Object.entries(input).map(([key, item]) =>
        [key, /^(?:password|passwd|api[_-]?key|access[_-]?token|authorization|cookie|set-cookie)$/i.test(key) ? '<REDACTED>' : clean(item)])) : input
  return jsonFile('evidence.json', clean(value))
}
