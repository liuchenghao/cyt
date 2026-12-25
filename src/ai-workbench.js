import { internalSkills } from './skill-names.js'
import { call, subscribe } from './api.js'
import { el, button, field, notice, option } from './ui.js'
import { createProposal } from './proposal.js'
import { resolveHref } from './href-navigation.js'
import { createAiRecovery } from './ai-recovery.js'

export function createAiWorkbench({ mode, runner, onRerun, onGenerated, onNavigateBusy, onPageNavigation }) {
  const adjusting = mode === 'adjust'
  const root = el('div', 'ai-workbench')
  const targetText = el('p', 'target-label')
  const form = el('form', 'ai-form card')
  const spec = field(adjusting ? '规格文件' : '输出规格路径（项目内）', {
    placeholder: 'cypress/e2e/ai-generated.cy.js',
  })
  spec.input.value = adjusting ? '' : 'cypress/e2e/ai-generated.cy.js'
  spec.input.readOnly = adjusting
  const skillLabel = el('label', 'form-field')
  const skill = el('select')
  skill.append(option('', '选择一个 Skill'))
  skillLabel.append(el('span', null, 'Skill'), skill)
  const refreshSkills = button('刷新 Skills', () => loadSkills(true))
  const skillDescription = el('p', 'muted')
  const instruction = field(adjusting ? '调整要求' : '用例生成要求', {
    tag: 'textarea', rows: 5,
    placeholder: adjusting
      ? '描述希望如何调整；也可以只填写下方某个步骤的调整说明。'
      : '描述需要覆盖的流程、边界条件和断言；AI 将结合选中的 Skill 生成用例。',
  })
  instruction.input.required = !adjusting
  const pageUrl = field('指定页面（URL 或路由）', { placeholder: 'http://localhost:8888/login' })
  pageUrl.input.setAttribute('aria-label', '调整页面')
  const pageDescription = field('页面说明 / 预期变化', { tag: 'textarea', rows: 2, placeholder: '说明这个页面的关键内容或希望验证的变化。' })
  pageDescription.input.setAttribute('aria-label', '页面说明')
  const caseDescription = field('用例说明', { tag: 'textarea', rows: 2 })
  caseDescription.input.setAttribute('aria-label', '用例说明')
  const stepEditor = el('div', 'adjust-step-list')
  stepEditor.append(el('h3', null, '指定需要调整的步骤'))
  const pageContext = field(adjusting ? '当前页面证据（可读取或补充）' : '指定页面信息（URL、变化说明或 DOM，可选）', {
    tag: 'textarea', rows: 3, placeholder: '可填写页面 DOM / 结构信息，或读取当前被测页面。',
  })
  const capture = button('读取当前被测页面', capturePage)
  const restore = button('返回原用例', restoreOriginal)
  const submit = button(adjusting ? '暂停并生成调整方案' : '按 Skill 生成用例', null, 'primary')
  submit.type = 'submit'
  const cancel = button('取消 AI', cancelAi)
  cancel.disabled = true
  const resume = button('继续运行', async () => {
    try { await runner.resume(); feedback.set('已继续运行', 'ok') }
    catch (error) { feedback.set(error, 'bad') }
  })
  const recovery = createAiRecovery({onRetry:() => form.requestSubmit(),onContinue:continueGeneration})
  const actions = el('div', 'actions')
  if (adjusting) actions.append(restore)
  actions.append(submit, recovery.retry, recovery.resume, cancel, resume)
  const feedback = notice()
  const streamDetails = el('details', 'ai-stream card')
  streamDetails.open = true
  streamDetails.append(el('summary', null, 'AI 实时输出'))
  const stream = el('pre', 'stream-output')
  stream.setAttribute('role', 'log')
  stream.setAttribute('aria-label', 'AI 实时输出')
  streamDetails.append(stream)
  const proposal = createProposal({
    mode: adjusting ? 'adjust' : 'generate',
    runner, refresh: runner.refreshProject, rerun: onRerun,
    onOverlay: value => runner.setOverride(value.specPath, value),
    hasOverlay: specPath => Boolean(runner.getOverride(specPath)),
    onBusy: (value) => { applying = value; sync() },
  })
  form.append(spec.wrapper)
  if (adjusting) form.append(pageUrl.wrapper, pageDescription.wrapper, caseDescription.wrapper, stepEditor)
  else form.append(skillLabel, refreshSkills, skillDescription)
  form.append(instruction.wrapper, pageContext.wrapper, capture,
    el('p', 'muted', adjusting
      ? '页面读取与脚本执行支持系统 WebView，会先暂停测试。调整只在当前会话覆盖；返回原用例会清除当前规格的全部调整。'
      : '读取或调整运行中的页面会先暂停测试。页面读取与脚本执行支持系统 WebView。'),
    actions, feedback.node)
  root.append(targetText, form, streamDetails, proposal.root)
  let target = null
  let activeId = ''
  let lastAttempt = null
  let busy = false
  let applying = false
  let capturing = false
  let cancelled = false
  let skillsProject = null
  let skillEntries = []
  let skillChosen = false

  function sync() {
    const context = runner.getContext()
    const locked = busy || applying || capturing
    submit.disabled = locked || !context.project || (adjusting && !target)
    cancel.disabled = !busy || cancelled
    recovery.sync(locked,!submit.disabled)
    capture.disabled = locked || !context.project
    refreshSkills.disabled = adjusting || locked || !context.project
    for (const input of [spec.input, skill, instruction.input, pageContext.input,
      pageUrl.input, pageDescription.input, caseDescription.input,
      ...stepEditor.querySelectorAll('input,textarea')]) input.disabled = locked
    restore.disabled = locked || !target || !runner.getOverride(target.spec)
    resume.hidden = !context.running || !context.paused
    resume.disabled = locked
    proposal.sync(locked)
  }

  async function loadSkills(force = false) {
    if (adjusting) return
    const project = runner.getContext().project
    if (!project || (!force && project === skillsProject)) return
    refreshSkills.disabled = true
    try {
      const result = await call('ai_skills', { project })
      if (project !== runner.getContext().project) return
      skillEntries = (Array.isArray(result) ? result : result.skills || []).filter(item => !internalSkills.includes(item.name))
      const previous = skill.value
      skill.replaceChildren(option('', '选择一个 Skill'))
      for (const entry of skillEntries) {
        const path = typeof entry === 'string' ? entry : entry.path || entry.filePath
        if (path) skill.append(option(path, typeof entry === 'string' ? entry : entry.name || path))
      }
      const previousExists = [...skill.options].some((entry) => entry.value === previous)
      const defaultSkill = skillEntries.find((entry) => entry.name === 'code-test-design')
      if (previous && previousExists || skillChosen && previousExists) skill.value = previous
      else if (defaultSkill) skill.value = defaultSkill.path || defaultSkill.filePath
      skillsProject = project
      skillDescription.textContent = skillEntries.length
        ? `发现 ${skillEntries.length} 个 Skill。`
        : '没有发现 Skill；请在设置中添加 Skill 文件或目录路径。'
    } catch (error) { feedback.set(error, 'bad') }
    finally { sync() }
  }

  skill.addEventListener('change', () => {
    skillChosen = true
    const entry = skillEntries.find((item) => typeof item !== 'string' && (item.path || item.filePath) === skill.value)
    skillDescription.textContent = entry?.description || ''
  })

  async function capturePage() {
    if (busy || applying || capturing) return
    capturing = true
    sync()
    feedback.set('正在暂停并读取页面…')
    try {
      await runner.pause()
      const context = await call('ai_page_context')
      let page = context
      if (typeof context === 'string') {
        try { page = JSON.parse(context) } catch { /* Keep the captured text as evidence. */ }
      }
      if (adjusting && page?.url && !pageUrl.input.value.trim()) pageUrl.input.value = page.url
      recovery.invalidate()
      pageContext.input.value = typeof context === 'string' ? context : JSON.stringify(context, null, 2)
      feedback.set('已读取当前页面，可补充指定页面说明。', 'ok')
    } catch (error) { feedback.set(error, 'bad') }
    finally { capturing = false; sync() }
  }

  async function navigateHref(href) {
    if (busy || applying || capturing) return
    let url
    const context = runner.getContext()
    const report = (message, kind = '') => { feedback.set(message, kind); onPageNavigation?.(message, kind) }
    try {
      url = resolveHref(href, context.baseUrl)
      if (context.browser !== 'webview://tauri') throw new Error('链接目标跳转当前只支持系统 WebView；请使用 WebView 运行并保留页面。')
    } catch (error) { report(String(error), 'bad'); return }
    capturing = true
    onNavigateBusy?.(true)
    sync()
    report('正在等待暂停并打开链接目标…')
    try {
      await runner.pause()
      if (context.project !== runner.getContext().project) throw new Error('项目已改变，取消页面跳转。')
      const page = await call('navigate_test_page', { url })
      if (context.project !== runner.getContext().project) throw new Error('项目已改变，取消页面跳转。')
      recovery.invalidate()
      target.pageUrl = page.url || url
      pageUrl.input.value = page.url || url
      pageContext.input.value = JSON.stringify(page, null, 2)
      report(`已打开链接目标：${page.url || url}。运行不会自动继续。`, 'ok')
    } catch (error) { report(`链接目标跳转失败：${error}`, 'bad') }
    finally { capturing = false; onNavigateBusy?.(false); sync() }
  }

  async function cancelAi() {
    if (!activeId || cancelled) return
    cancelled = true
    recovery.invalidate()
    sync()
    feedback.set('正在取消 AI…')
    try { await call('ai_cancel', { id: activeId }) }
    catch (error) { feedback.set(error, 'bad') }
  }

  subscribe('ai-event', (event) => {
    if (cancelled) return
    recovery.event(event)
    if (event.type === 'error') sync()
    if (!activeId || event.id !== activeId || cancelled) return
    let text = event.text || ''
    if (event.type === 'model') {
      text = `实际模型：${event.provider} / ${event.model}\n`
      feedback.set(`正在使用 ${event.model} 生成方案…`)
    } else if (event.type === 'tool_execution_start') {
      text = `${event.toolName === 'project_read' ? '读取文件' : '查看目录'}：${event.path || '项目'}\n`
      feedback.set('AI 正在读取项目源码…')
    } else if (event.type === 'tool_execution_end' && event.isError) {
      text = `读取未完成：${event.toolName}；AI 将依据已有信息继续。\n`
    } else if (event.type === 'finalizing' || event.type === 'repairing') {
      feedback.set(text)
    }
    if (text) {
      const prefix = ['text', 'text_delta', 'delta'].includes(event.type) ? '' : `\n[${event.type}] `
      stream.textContent = (stream.textContent + prefix + text).slice(-200000)
      stream.scrollTop = stream.scrollHeight
    }
  }, (error) => feedback.set(error, 'bad'))

  function restoreOriginal() {
    if (!target || !runner.restoreOverride(target.spec)) return
    recovery.invalidate()
    proposal.clear()
    feedback.set('已清除当前规格的全部内存调整；重新运行时将使用磁盘上的原用例。', 'ok')
    sync()
  }

  function selectedSteps() {
    return [...stepEditor.querySelectorAll('.adjust-step')].flatMap(row => {
      const checkbox = row.querySelector('input[type=checkbox]')
      if (!checkbox.checked) return []
      return [{
        index: Number(row.dataset.index),
        command: row.dataset.command,
        description: row.querySelector('textarea').value.trim(),
      }]
    })
  }

  function renderSteps(steps = [], preserve = false) {
    const previous = new Map(preserve ? [...stepEditor.querySelectorAll('.adjust-step')]
      .map(row => [`${row.dataset.index}\n${row.dataset.command}`, row]) : [])
    stepEditor.replaceChildren(el('h3', null, '指定需要调整的步骤'))
    if (!steps.length) {
      stepEditor.append(el('p', 'muted', '运行该用例后会显示步骤；可选中步骤并填写单步调整说明。'))
      return
    }
    for (const step of steps) {
      const existing = previous.get(`${step.index}\n${step.command || ''}`)
      if (existing) { stepEditor.append(existing); continue }
      const row = el('div', 'adjust-step')
      row.dataset.index = String(step.index)
      row.dataset.command = step.command || ''
      const choose = el('input')
      choose.type = 'checkbox'
      choose.setAttribute('aria-label', `选择第 ${step.index} 步`)
      const command = el('code', null, `${step.index}. ${step.command || '未记录步骤'}`)
      const description = el('textarea')
      description.rows = 2
      description.placeholder = '本步骤的调整要求（选中此步骤后生效）'
      description.addEventListener('input', () => { if (description.value.trim()) choose.checked = true })
      row.append(choose, command, description)
      stepEditor.append(row)
    }
  }

  async function sendProposal(request, selectedTarget) {
    lastAttempt={request,selectedTarget}
    recovery.begin(request.id)
    const result=await call(adjusting ? 'ai_adjust' : 'ai_generate',{request})
    if (cancelled) return
    if (request.project !== runner.getContext().project) throw new Error('项目已改变，请重试生成。')
    proposal.show(result,{project:request.project,target:selectedTarget})
    recovery.clear()
    feedback.set(adjusting ? '调整方案已生成。审阅后叠加运行，不会写回源文件。' : '方案已生成。请审阅差异，再应用用例或页面修改。','ok')
    onGenerated?.(result)
  }

  async function continueGeneration(resumeToken) {
    if (busy || applying || capturing || !lastAttempt) return
    if (lastAttempt.request.project !== runner.getContext().project) return feedback.set('项目已改变，请重试生成。','bad')
    busy=true;cancelled=false;activeId=Array.from(crypto.getRandomValues(new Uint8Array(16)),byte => byte.toString(16).padStart(2,'0')).join('')
    const attempt=lastAttempt
    recovery.begin(activeId)
    stream.textContent+='\n—— 继续原任务（不重新读取项目）——\n'
    sync()
    try {
      if (adjusting) await runner.pause()
      if (cancelled) return
      feedback.set('正在接着原会话整理完整提案…')
      await sendProposal({id:activeId,resumeToken,project:attempt.request.project},attempt.selectedTarget)
    } catch (error) {recovery.fail();feedback.set(cancelled ? 'AI 已取消，运行保持当前状态。' : error,'bad')}
    finally {busy=false;activeId='';sync()}
  }

  for (const type of ['input','change']) form.addEventListener(type,() => {recovery.invalidate();sync()})

  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (busy || applying || capturing) return
    const context = runner.getContext()
    if (!context.project) return feedback.set('请先打开项目。', 'bad')
    if (adjusting && !target) return feedback.set('请先从用例列表选择要调整的用例。', 'bad')
    const steps = selectedSteps()
    const hasStructuredAdjustment = adjusting && (
      (pageUrl.input.value.trim() && pageUrl.input.value.trim() !== (target?.pageUrl || '')) ||
      pageDescription.input.value.trim() ||
      (caseDescription.input.value.trim() && caseDescription.input.value.trim() !== (target?.test || '')) ||
      steps.some(step => step.description)
    )
    if (!instruction.input.value.trim() && !hasStructuredAdjustment) return feedback.set('请填写调整要求，或为指定页面/步骤填写调整说明。', 'bad')
    if (!spec.input.value.trim()) return feedback.set('请填写规格路径。', 'bad')
    if (!adjusting && !skill.value) return feedback.set('请先选择一个 Skill；可在设置中添加搜索路径。', 'bad')
    busy = true
    cancelled = false
    activeId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')
    stream.textContent = ''
    recovery.clear()
    proposal.clear()
    sync()
    feedback.set(adjusting ? '等待测试在命令边界暂停…' : '正在生成用例…')
    const selectedTarget = target ? { ...target } : null
    try {
      if (adjusting) await runner.pause()
      if (cancelled) return
      if (context.project !== runner.getContext().project) throw new Error('项目已改变，请重新生成。')
      const adjustment = adjusting ? {
        pageContext: {
          url: pageUrl.input.value.trim(),
          description: pageDescription.input.value.trim(),
          evidence: pageContext.input.value.trim(),
        },
        caseDescription: caseDescription.input.value.trim(),
        steps,
        sourceOverride: runner.getOverride(selectedTarget.spec)?.updated || null,
      } : null
      await sendProposal({
          id: activeId, project: context.project, spec: spec.input.value.trim(),
          test: selectedTarget?.test || '', instruction: instruction.input.value.trim(),
          skillPath: adjusting ? null : skill.value || null,
          pageContext: adjusting ? adjustment.pageContext : pageContext.input.value.trim() || null,
          ...(adjusting ? { caseDescription: adjustment.caseDescription, steps: adjustment.steps, sourceOverride: adjustment.sourceOverride } : {}),
      },selectedTarget)
    } catch (error) { recovery.fail(); feedback.set(cancelled ? 'AI 已取消，运行保持当前状态。' : error, 'bad') }
    finally {
      if (cancelled) feedback.set('AI 已取消，运行保持当前状态。')
      busy = false
      activeId = ''
      sync()
    }
  })

  function setTarget(value) {
    if (busy || applying || capturing) { feedback.set('请先完成或取消当前 AI 操作。', 'bad'); return false }
    if (target?.spec === value.spec && target?.test === value.test) {
      target = { ...value, pageUrl: target.pageUrl || value.pageUrl }
      renderSteps(value.steps || [], true)
      sync()
      return true
    }
    target = value
    recovery.clear(); lastAttempt = null
    spec.input.value = value.spec
    targetText.textContent = `${value.spec} · ${value.test}`
    instruction.input.value = ''
    caseDescription.input.value = value.test || ''
    pageUrl.input.value = value.pageUrl || ''
    pageDescription.input.value = ''
    renderSteps(value.steps || [])
    pageContext.input.value = ''
    stream.textContent = ''
    proposal.clear()
    feedback.set()
    if (!adjusting) loadSkills()
    sync()
    return true
  }

  function projectChanged() {
    skillsProject = null
    recovery.clear(); lastAttempt = null
    if (!busy && !applying && !capturing) {
      target = null
      targetText.textContent = ''
      proposal.clear()
      pageUrl.input.value = ''
      pageDescription.input.value = ''
      caseDescription.input.value = ''
      renderSteps([])
      pageContext.input.value = ''
    }
    sync()
  }

  sync()
  return { root, setTarget, navigateHref, sync, loadSkills, projectChanged, isBusy: () => busy || applying || capturing }
}
