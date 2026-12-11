import { call, subscribe } from './api.js'
import { el, button, field, notice, option } from './ui.js'
import { createProposal } from './proposal.js'

export function createAiWorkbench({ mode, runner, onRerun, onGenerated }) {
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
  skill.append(option('', adjusting ? '不附加 Skill' : '选择一个 Skill'))
  skillLabel.append(el('span', null, 'Skill'), skill)
  const refreshSkills = button('刷新 Skills', () => loadSkills(true))
  const skillDescription = el('p', 'muted')
  const instruction = field(adjusting ? '本条用例与页面的调整要求' : '用例生成要求', {
    tag: 'textarea', rows: 5,
    placeholder: adjusting
      ? '描述预期行为、需要调整的步骤，以及指定页面应该发生的变化。'
      : '描述需要覆盖的流程、边界条件和断言；AI 将结合选中的 Skill 生成用例。',
  })
  instruction.input.required = true
  const pageContext = field('指定页面信息（URL、变化说明或 DOM，可选）', {
    tag: 'textarea', rows: 3, placeholder: '填写目标页面地址和页面变化，或读取当前被测页面。',
  })
  const capture = button('读取当前被测页面', capturePage)
  const submit = button(adjusting ? '暂停并生成调整方案' : '按 Skill 生成用例', null, 'primary')
  submit.type = 'submit'
  const cancel = button('取消 AI', cancelAi)
  cancel.disabled = true
  const resume = button('继续运行', async () => {
    try { await runner.resume(); feedback.set('已继续运行', 'ok') }
    catch (error) { feedback.set(error, 'bad') }
  })
  const actions = el('div', 'actions')
  actions.append(submit, cancel, resume)
  const feedback = notice()
  const streamDetails = el('details', 'ai-stream card')
  streamDetails.open = true
  streamDetails.append(el('summary', null, 'AI 实时输出'))
  const stream = el('pre', 'stream-output')
  stream.setAttribute('role', 'log')
  stream.setAttribute('aria-label', 'AI 实时输出')
  streamDetails.append(stream)
  const proposal = createProposal({
    runner, refresh: runner.refreshProject, rerun: onRerun,
    onBusy: (value) => { applying = value; sync() },
  })
  form.append(spec.wrapper, skillLabel, refreshSkills, skillDescription,
    instruction.wrapper, pageContext.wrapper, capture,
    el('p', 'muted', '读取或调整运行中的页面会先暂停测试。页面读取与脚本执行支持系统 WebView。'),
    actions, feedback.node)
  root.append(targetText, form, streamDetails, proposal.root)
  let target = null
  let activeId = ''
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
    capture.disabled = locked || !context.project
    refreshSkills.disabled = locked || !context.project
    for (const input of [spec.input, skill, instruction.input, pageContext.input]) input.disabled = locked
    resume.hidden = !context.running || !context.paused
    resume.disabled = locked
    proposal.sync(locked)
  }

  async function loadSkills(force = false) {
    const project = runner.getContext().project
    if (!project || (!force && project === skillsProject)) return
    refreshSkills.disabled = true
    try {
      const result = await call('ai_skills', { project })
      if (project !== runner.getContext().project) return
      skillEntries = Array.isArray(result) ? result : result.skills || []
      const previous = skill.value
      skill.replaceChildren(option('', adjusting ? '不附加 Skill' : '选择一个 Skill'))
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
      pageContext.input.value = typeof context === 'string' ? context : JSON.stringify(context, null, 2)
      feedback.set('已读取当前页面，可补充指定页面的变化要求。', 'ok')
    } catch (error) { feedback.set(error, 'bad') }
    finally { capturing = false; sync() }
  }

  async function cancelAi() {
    if (!activeId || cancelled) return
    cancelled = true
    sync()
    feedback.set('正在取消 AI…')
    try { await call('ai_cancel', { id: activeId }) }
    catch (error) { feedback.set(error, 'bad') }
  }

  subscribe('ai-event', (event) => {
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

  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (busy || applying || capturing) return
    const context = runner.getContext()
    if (!context.project) return feedback.set('请先打开项目。', 'bad')
    if (!instruction.input.value.trim()) return feedback.set('请填写生成或调整要求。', 'bad')
    if (!spec.input.value.trim()) return feedback.set('请填写规格路径。', 'bad')
    if (!adjusting && !skill.value) return feedback.set('请先选择一个 Skill；可在设置中添加搜索路径。', 'bad')
    busy = true
    cancelled = false
    activeId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')
    stream.textContent = ''
    proposal.clear()
    sync()
    feedback.set(adjusting ? '等待测试在命令边界暂停…' : '正在生成用例…')
    const selectedTarget = target ? { ...target } : null
    try {
      if (adjusting) await runner.pause()
      if (cancelled) return
      if (context.project !== runner.getContext().project) throw new Error('项目已改变，请重新生成。')
      const result = await call(adjusting ? 'ai_adjust' : 'ai_generate', {
        request: {
          id: activeId, project: context.project, spec: spec.input.value.trim(),
          test: selectedTarget?.test || '', instruction: instruction.input.value.trim(),
          skillPath: skill.value || null, pageContext: pageContext.input.value.trim() || null,
        },
      })
      if (!cancelled) {
        proposal.show(result, { project: context.project, target: selectedTarget })
        feedback.set('方案已生成。请审阅差异，再应用用例或页面修改。', 'ok')
        onGenerated?.(result)
      }
    } catch (error) { feedback.set(cancelled ? 'AI 已取消，运行保持当前状态。' : error, 'bad') }
    finally {
      if (cancelled) feedback.set('AI 已取消，运行保持当前状态。')
      busy = false
      activeId = ''
      sync()
    }
  })

  function setTarget(value) {
    if (busy || applying || capturing) { feedback.set('请先完成或取消当前 AI 操作。', 'bad'); return false }
    target = value
    spec.input.value = value.spec
    targetText.textContent = `${value.spec} · ${value.test}`
    instruction.input.value = ''
    pageContext.input.value = ''
    stream.textContent = ''
    proposal.clear()
    feedback.set()
    loadSkills()
    sync()
    return true
  }

  function projectChanged() {
    skillsProject = null
    if (!busy && !applying && !capturing) {
      target = null
      targetText.textContent = ''
      proposal.clear()
      pageContext.input.value = ''
    }
    sync()
  }

  sync()
  return { root, setTarget, sync, loadSkills, projectChanged, isBusy: () => busy || applying || capturing }
}
