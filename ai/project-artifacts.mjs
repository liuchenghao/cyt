import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runtimeEnv } from './runtime-env.mjs'

const renderer = fileURLToPath(new URL('./render-project-artifacts.py', import.meta.url))
const xmindBuilder = fileURLToPath(new URL('../.agents/skills/code-test-design/scripts/build_xmind.py', import.meta.url))
const phases = { before: '规格前置', beforeEach: '用例前置', test: '测试步骤', afterEach: '用例清理', after: '规格清理' }
const md = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/[|`]/g, '\\$&').replace(/\r?\n/g, ' ')
const topic = (title, children = []) => ({ title, children })
const displayedSteps = phase => phase.chains?.length ? phase.chains.flatMap((chain,index)=>chain.map(step=>`[执行链 ${index+1}] ${step}`)) : phase.steps

export function buildProjectArtifacts(project, design, secret = '') {
  if (!Array.isArray(design) || !design.length || design.length > 50 || JSON.stringify(design).length > 2 * 1024 * 1024) throw new Error('项目文档设计数据为空或超过限制')
  const expected = project.files.filter(file => file.path.includes('.cy.')).map(file => file.path)
  if (design.length !== expected.length || new Set(design.map(spec => spec.path)).size !== expected.length) throw new Error('项目文档必须覆盖当前全部规格')
  const clean = value => (secret ? String(value).replaceAll(secret, '<REDACTED>') : String(value)).toWellFormed()
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, char=>`\\u${char.charCodeAt(0).toString(16).padStart(4,'0')}`)
  const specs = design.map(spec => {
    if (!project.files.some(file => file.path === spec.path) || !Array.isArray(spec.cases) || !spec.cases.length) throw new Error('项目文档与当前规格不匹配')
    return { path: clean(spec.path), cases: spec.cases.map(test => ({ title: clean(test.title),
      phases: test.phases.map(phase => ({ name: phase.name, steps: phase.steps.map(clean),
        ...(phase.chains ? {chains:phase.chains.map(chain=>chain.map(clean))} : {}) })) })) }
  })
  const title = clean(project.projectName || '自动化测试项目')
  const count = specs.reduce((total, spec) => total + spec.cases.length, 0)
  const notice = '本文件由最终 Cypress 规格静态解析生成，尚未执行。语法检查通过不等于业务正确；执行链内共享定位主体，不同链重置主体；动态地址以 baseUrl 配置占位表示。未提供独立需求规则时，只记录规格行为和断言。'
  const cases = [`# ${md(title)} · 测试用例文档`, '', notice, '', `- 规格数：${specs.length}`, `- 用例数：${count}`, `- 来源：${md(clean(project.source || '未记录'))}`, `- 页面：${md(clean(project.baseUrl || '未指定'))}`, '', '## 提案摘要（仅供参考）', '', md(clean(project.summary)), '']
  const flow = [`# ${md(title)} · 项目流程`, '', notice, '', '## 规格流程概览', '', '分支展示规格及代表步骤，不表示规格之间存在业务依赖。完整步骤见测试用例文档。', '', '![项目流程图](项目流程.png)', '', '```mermaid', 'flowchart LR', '  entry["项目入口"]']
  const diagram = { title: title.slice(0, 100), nodes: [] }
  const flowTopics = []
  const flowDetails = []
  const testTopics = []
  let number = 0
  for (const [index, spec] of specs.entries()) {
    flow.push(`  entry --> s${index}["${md(spec.path).replaceAll('"', '&quot;')} · ${spec.cases.length} 个用例"]`)
    const representative = spec.cases[0].phases.flatMap(displayedSteps).slice(0, 3).map(step => step.slice(0, 180)).join(' → ')
    diagram.nodes.push(`${index + 1}. ${spec.path.slice(0, 250)}（${spec.cases.length} 个用例）\n代表步骤（节选）：${representative}`)
    const caseFlows=spec.cases.map(test=>{
      const phaseFlows=test.phases.map(phase=>{
        const children=phase.chains?.length ? phase.chains.map((chain,n)=>topic(`执行链 ${n+1}`,chain.map(step=>topic(step)))) : phase.steps.map(step=>topic(step))
        return topic(phases[phase.name] || phase.name,children)
      })
      return topic(test.title,phaseFlows)
    })
    flowTopics.push(topic(spec.path,caseFlows))
    const topics = []
    for (const test of spec.cases) {
      const id = `TC-${String(++number).padStart(3, '0')}`
      flowDetails.push(`### ${id} · ${md(test.title)}`, '')
      for(const phase of test.phases)flowDetails.push(`**${phases[phase.name] || phase.name}**`, ...displayedSteps(phase).map((step,n)=>`${n+1}. ${md(step)}`), '')
      const before = test.phases.filter(phase => ['before', 'beforeEach'].includes(phase.name)).flatMap(displayedSteps)
      const steps = test.phases.filter(phase => !['before', 'beforeEach'].includes(phase.name)).flatMap(phase => displayedSteps(phase).map(step => `[${phases[phase.name] || phase.name}] ${step}`))
      const assertions = test.phases.flatMap(phase => phase.steps).filter(step => /^(should|and)\b/.test(step))
      const expected = assertions.length ? assertions : ['没有显式断言；不能据此确认业务结果。']
      cases.push(`## ${id} · ${md(test.title)}`, '', `- 规格：${md(spec.path)}`, '- 执行状态：未执行', '- 规则来源：未单独提供；以下预期来自规格断言', '', '### 前置条件', '', ...(before.length ? before : ['无显式前置命令']).map((step, n) => `${n + 1}. ${md(step)}`), '', '### 测试步骤及清理', '', ...steps.map((step, n) => `${n + 1}. ${md(step)}`), '', '### 预期结果', '', ...expected.map(step => `- ${md(step)}`), '')
      topics.push(topic(`${id} ${test.title}`, [topic('前置条件', (before.length ? before : ['无显式前置命令']).map(step => topic(step))), topic('测试步骤', steps.map(step => topic(step))), topic('预期结果', expected.map(step => topic(step)))]))
    }
    testTopics.push(topic(spec.path, topics))
  }
  flow.push('```', '', '## 操作流程', '', ...flowDetails, '## 完整流程依据', '', '用例的前置、操作、断言及清理均由运行器解析；跳过或 only 过滤的用例不在当前可执行清单内。', '[完整测试用例文档](测试用例.md)', '')
  const tree = { sheets: [{ title: '操作流程', root: topic(title, [topic('当前范围', [topic(clean(project.baseUrl || '未指定页面')), topic(notice)]), ...flowTopics]) }, { title: '测试用例', root: topic(title, testTopics) }] }
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ttt-project-artifacts-'))
  try {
    try { execFileSync(runtimeEnv('PYTHON') || (process.platform==='win32'?'python':'python3'), [renderer, temporary, xmindBuilder], { input: JSON.stringify({ diagram, tree }), timeout: 20000, maxBuffer: 256 * 1024, windowsHide:true }) }
    catch (error) { throw new Error(`生成 PNG/XMind 失败（请检查 Python 运行时、Pillow、中文字体或 UTF-8 输入）：${error.message}`) }
    const png = fs.readFileSync(path.join(temporary, '项目流程.png'))
    const xmind = fs.readFileSync(path.join(temporary, '业务流程与测试点.xmind'))
    if (!png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || xmind.subarray(0, 2).toString() !== 'PK') throw new Error('流程图或 XMind 产物格式无效')
    const artifacts = [
      { path: 'docs/测试用例.md', mime: 'text/markdown', encoding: 'utf8', content: cases.join('\n') },
      { path: 'docs/项目流程.md', mime: 'text/markdown', encoding: 'utf8', content: flow.join('\n') },
      { path: 'docs/项目流程.png', mime: 'image/png', encoding: 'base64', content: png.toString('base64') },
      { path: 'docs/业务流程与测试点.xmind', mime: 'application/x-xmind', encoding: 'base64', content: xmind.toString('base64') },
    ]
    if (artifacts.reduce((bytes, file) => bytes + artifactBytes(file).length, 0) > 4 * 1024 * 1024) throw new Error('项目文档产物超过 4 MiB')
    return artifacts
  } finally { fs.rmSync(temporary, { recursive: true, force: true }) }
}

export function artifactBytes(file) {
  return Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8')
}
