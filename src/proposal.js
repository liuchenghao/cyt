import { call } from './api.js'
import { el, button, notice } from './ui.js'
import { diffLines } from './proposal-diff.js'
import { describeRun } from './runner-view.js'
import { linkSourceLines, renderSource, revealLine } from './source-editor.js'

export function createProposal({ runner, refresh, rerun, mode = 'generate', onOverlay = () => {}, hasOverlay = () => false, onBusy = () => {} }) {
  const adjusting = mode === 'adjust'
  const root = el('section', 'proposal card')
  root.hidden = true
  const title = el('h2', null, '待审阅方案')
  const summary = el('p', 'proposal-summary')
  const path = el('p', 'muted')
  const diff = el('pre', 'proposal-diff')
  diff.setAttribute('aria-label', '用例修改差异')
  const full = el('details', 'source-review')
  full.append(el('summary', null, '查看修改前后的完整源码'))
  const sources = el('div', 'source-columns')
  const before = el('pre', 'source-code')
  const after = el('pre', 'source-code')
  const oldSource = el('div')
  const newSource = el('div')
  oldSource.append(el('h3', null, '修改前'), before)
  newSource.append(el('h3', null, '修改后'), after)
  sources.append(oldSource, newSource)
  full.append(el('p', 'muted diff-legend', '红色：修改前被替换或删除的内容；绿色：修改后新增或替换的内容。'), sources)
  const pageReview = el('details', 'source-review')
  pageReview.append(el('summary', null, '查看指定页面的调整脚本'))
  const script = el('pre', 'source-code')
  pageReview.append(script)
  const validation = el('p', 'form-notice')
  const feedback = notice()
  const apply = button(adjusting ? '叠加调整（不改源文件）' : '应用用例修改', applySpec, 'primary')
  const applyPage = button('执行页面调整', applyPageScript)
  const run = button(adjusting ? '运行调整后的用例' : '重跑此用例', runCase)
  const actions = el('div', 'actions')
  actions.append(apply, applyPage, run)
  root.append(title, summary, path, validation, diff, full, pageReview,
    el('p', 'muted', adjusting
      ? '调整只在当前会话覆盖。继续运行仍执行已解析的步骤；结束当前运行后重跑，调整才会生效。返回原用例会清除当前规格的全部调整。'
      : '先审阅再应用。继续运行会执行已解析的原有步骤；保存后的用例需要重跑才生效。'), actions, feedback.node)
  let proposal = null
  let project = ''
  let target = null
  let busy = false
  let applied = false
  let pageApplied = false
  let externalLocked = false

  function sync(locked = externalLocked) {
    externalLocked = locked
    const context = runner.getContext()
    const differentProject = context.project !== project
    apply.disabled = externalLocked || busy || !proposal || applied || differentProject || proposal.validation?.ok !== true || proposal.original === proposal.updated
    applyPage.disabled = externalLocked || busy || !proposal?.pageScript || pageApplied || differentProject
    run.hidden = !target || (adjusting ? !hasOverlay(proposal?.specPath) : !applied)
    run.disabled = externalLocked || busy || context.running || differentProject
  }

  async function perform(action) {
    if (busy || !proposal) return
    if (runner.getContext().project !== project) return feedback.set('项目已改变，请为当前项目重新生成方案。', 'bad')
    busy = true
    onBusy(true)
    sync()
    feedback.set('正在处理…')
    try { await action() }
    catch (error) { feedback.set(error, 'bad') }
    finally { busy = false; onBusy(false); sync() }
  }

  function applySpec() {
    return perform(async () => {
      await runner.pause()
      if (adjusting) {
        await onOverlay(proposal, target)
        applied = true
        feedback.set('用例调整已在内存中叠加；源规格文件未修改，可运行调整版或返回原用例。', 'ok')
        return
      }
      await call('ai_apply', { request: { project, proposalId: proposal.proposalId } })
      applied = true
      await refresh()
      feedback.set('用例修改已保存。可继续当前运行，或结束当前运行后重跑此用例。', 'ok')
    })
  }

  function applyPageScript() {
    return perform(async () => {
      await runner.pause()
      await call('ai_page_apply', { script: proposal.pageScript })
      pageApplied = true
      feedback.set('页面调整已执行；可在被测窗口检查效果。', 'ok')
    })
  }

  function runCase() {
    return perform(async () => {
      if (runner.getContext().running) throw new Error('请先结束当前运行，再重跑此用例。')
      feedback.set(adjusting ? '正在运行调整后的用例…' : '正在重跑此用例…')
      const result = await rerun(target)
      const outcome = describeRun(result)
      feedback.set(outcome.message, outcome.kind)
    })
  }

  function show(value, context) {
    if (!value?.proposalId || typeof value.original !== 'string' || typeof value.updated !== 'string') {
      throw new Error('AI 返回的修改方案不完整，请重试。')
    }
    proposal = value
    project = context.project
    target = context.target || null
    applied = false
    pageApplied = false
    root.hidden = false
    summary.textContent = value.summary || '请审阅以下修改'
    validation.textContent = value.validation?.ok === true
      ? `运行器解析检查通过${value.validation.tests?.length ? `，包含 ${value.validation.tests.length} 条用例` : ''}。`
      : `运行器解析检查未通过，无法${adjusting ? '叠加调整' : '保存用例'}：${value.validation?.error || '未获得解析检查结果'}`
    validation.className = `form-notice ${value.validation?.ok === true ? 'ok' : 'bad'}`
    path.textContent = value.specPath || ''
    const sourceLines = diffLines(value.original, value.updated, { full: true })
    renderSource(before, value.original, '', sourceLines.filter(line => line.kind !== 'added'))
    const error = value.validation?.ok ? '' : value.validation?.error || ''
    renderSource(after, value.updated, error, sourceLines.filter(line => line.kind !== 'removed'))
    if (error) linkSourceLines(validation, value.specPath, after.childElementCount, line => {
      full.open = true
      revealLine(after, line)
    })
    renderSource(script, value.pageScript || '')
    pageReview.hidden = !value.pageScript
    applyPage.hidden = !value.pageScript
    diff.replaceChildren()
    const lines = diffLines(value.original, value.updated)
    // The compact diff includes up to three unchanged lines before the edit.
    let oldLine = Math.max(1, sourceLines.findIndex(line => line.kind !== 'context') - 2)
    let newLine = oldLine
    diff.style.setProperty('--line-digits', String(Math.max(2, String(sourceLines.length).length)))
    for (const line of lines) {
      const prefix = line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '
      const row = el('span', `source-line diff-line ${line.kind}`, `${prefix} ${line.text}\n`)
      row.dataset.line = String(line.kind === 'removed' ? oldLine : newLine)
      if (line.kind !== 'added') oldLine++
      if (line.kind !== 'removed') newLine++
      diff.append(row)
    }
    if (!lines.length) diff.textContent = '用例源码没有变化。'
    feedback.set()
    sync()
  }

  return { root, show, sync, clear() {
    proposal = null; project = ''; target = null; applied = false; pageApplied = false; root.hidden = true
    for (const node of [summary, path, validation, diff, before, after, script]) node.replaceChildren()
    full.open = false; pageReview.open = false; feedback.set(); sync()
  } }
}
