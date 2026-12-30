import { automationSkills, internalSkills, sourceSkillNames as SOURCE_SKILLS } from './skill-names.js'
import { call, subscribe } from './api.js'
import { el, button, field, notice, option } from './ui.js'
import { createProjectReview } from './project-review.js'
import { createProposal } from './proposal.js'
import { createCertificateSwitch } from './certificate-switch.js'
import { createSourceEditor } from './source-editor.js'
import { parsePageSnapshot } from './page-snapshot.js'
import { createAiRecovery } from './ai-recovery.js'
import { REQUIREMENTS_FILE_BYTES, REQUIREMENTS_FILE_MIB, REQUIREMENTS_TEXT_CHARS, REQUIREMENTS_TEXT_ERROR } from '../ai/requirements-limits.mjs'

const SOURCES = [
  ['link', '页面生成'], ['project', '代码生成'],
  ['tests', '用例生成'], ['requirements', '文档生成'], ['manual', '手动生成'],
]
const projectMode = value => value === 'batch' || value === 'grouped'

export function createProjectGenerator({ runner, certificatePolicy, onOpen }) {
  const root = el('div', 'ai-workbench project-generator')
  const resetButton = button('重置', resetGeneration)
  resetButton.setAttribute('aria-label', '重置生成 / 更新测试用例')
  resetButton.title = '清空本页输入、探测结果、AI 输出和审阅草案；保留当前项目、Skill、证书选项和保存目录，不删除已保存文件。'
  const generationDetails = el('details', 'generation-panel card')
  generationDetails.open = true
  generationDetails.append(el('summary', null, '用例生成'))
  const form = el('form', 'ai-form')
  const sourceList = el('fieldset', 'generation-sources')
  sourceList.append(el('legend', null, '生成 / 更新依据（可多选）'))
  const checks = new Map()
  for (const [id, label] of SOURCES) {
    const input = el('input')
    input.type = 'checkbox'
    input.value = id
    input.addEventListener('change', sync)
    const wrapper = el('label', 'check-label generation-source')
    wrapper.append(input, el('span', null, label))
    sourceList.append(wrapper)
    checks.set(id, input)
  }
  const mode = el('select')
  mode.setAttribute('aria-label', '输出方式')
  mode.append(option('grouped', '生成项目（每个用例一个脚本，每类用例一个目录）'), option('single', '在当前项目内生成单个规格'), option('update', '更新已运行的用例'))
  const modeField = el('label', 'form-field')
  modeField.append(el('span', null, '输出方式'), mode)
  const outputHint = el('p', 'muted generation-output-hint')
  const url = field('页面链接', { type: 'url', placeholder: 'https://example.com 或 http://127.0.0.1:8888' })
  const probe = button('探测链接页面', probePage)
  const certificate = createCertificateSwitch(certificatePolicy)
  const snapshotText = el('p', 'form-notice')
  const linkRow = el('div', 'form-inline generation-link-row')
  linkRow.append(url.wrapper, certificate.root, probe)
  const linkWarning = el('div', 'generation-link-warning')
  linkWarning.append(certificate.warning)
  const snapshotEditor = createSourceEditor({ title: '查看页面探测结果', onSave: applySnapshot, onEditing: sync })
  const snapshotDetails = snapshotEditor.root
  snapshotDetails.hidden = true
  const projectHint = el('p', 'muted')
  const automationSpecs = el('div', 'generation-test-sources')
  const requirements = field('需求文档文字', { tag: 'textarea', rows: 6, placeholder: `粘贴需求文字，或上传 DOC、DOCX、HTML、TXT、MD、JSON。文件最多 ${REQUIREMENTS_FILE_MIB} MiB；提取后的正文单次最多 50 万字符，超出请按章节拆分。` })
  requirements.input.setAttribute('aria-label', '需求文档文字')
  const file = field('上传需求文档', { type: 'file' })
  file.input.accept = '.doc,.docx,.html,.htm,.txt,.text,.md,.markdown,.json'
  file.input.hidden = true
  file.input.setAttribute('aria-label', '上传需求文档')
  const chooseFile = button('选择文件', () => { if (!chooseFile.disabled) file.input.click() })
  chooseFile.setAttribute('aria-label', '上传需求文档：选择文件')
  const fileName = el('span', 'muted generation-file-name', '未选择文件')
  fileName.setAttribute('role', 'status')
  const upload = el('div', 'generation-upload')
  upload.append(el('span', 'muted', '上传需求文档'), chooseFile, fileName, file.input)
  const requirementsSection = el('div', 'form-field generation-requirements')
  const requirementsHeading = el('div', 'generation-requirements-heading')
  const requirementsLabel = el('label', null, '需求文档文字')
  requirements.input.id = 'generation-requirements'
  requirementsLabel.htmlFor = requirements.input.id
  requirementsHeading.append(requirementsLabel, upload)
  requirementsSection.append(requirementsHeading, requirements.input)
  const manual = field('手动用例描述', { tag: 'textarea', rows: 5, placeholder: '填写场景、前置条件、操作步骤、输入与预期结果。可与其他来源组合。' })
  manual.input.setAttribute('aria-label', '手动用例描述')
  const skillField = el('label', 'form-field')
  const skill = el('select', 'generation-skill')
  skillField.append(el('span', null, '合并与评审 Skill'), skill)
  const refresh = button('刷新 Skills', () => loadSkills(true))
  const skillRow = el('div', 'form-inline generation-skill-row')
  skillRow.append(skillField, refresh)
  const skillDescription = el('p', 'muted generation-skill-description')
  const composition = el('p', 'muted generation-skill-composition')
  composition.setAttribute('role', 'status')
  const instruction = field('生成 / 更新要求（可选）', { tag: 'textarea', rows: 4,
    placeholder: '说明期望覆盖的流程、边界、断言或需要更新的行为。可与上方依据自由组合。' })
  const outputPath = field('单规格输出路径', { placeholder: 'cypress/e2e/generated/generated-case.cy.js' })
  outputPath.input.value = 'cypress/e2e/generated/generated-case.cy.js'
  const targets = el('select')
  const targetField = el('label', 'form-field')
  targetField.append(el('span', null, '要更新的已运行用例'), targets)
  const submit = button('生成', null, 'primary')
  submit.type = 'submit'
  const cancel = button('取消 AI', async () => {
    if (!activeId) return
    cancelled = true
    recovery.invalidate()
    sync()
    try { await call('ai_cancel', { id: activeId }) }
    catch (error) { feedback.set(error, 'bad') }
  })
  const recovery = createAiRecovery({onRetry:() => form.requestSubmit(),onContinue:continueGeneration})
  const actions = el('div', 'actions')
  actions.append(submit, recovery.retry, recovery.resume, cancel)
  const feedback = notice()
  feedback.node.dataset.generationFeedback = ''
  const instructionSection = el('div', 'form-field generation-instruction')
  const instructionHeading = el('div', 'generation-instruction-heading')
  const instructionLabel = el('label', null, '生成 / 更新要求（可选）')
  instruction.input.id = 'generation-instruction'
  instructionLabel.htmlFor = instruction.input.id
  instruction.input.setAttribute('aria-label', '生成 / 更新要求（可选）')
  instructionHeading.append(instructionLabel, actions)
  instructionSection.append(instructionHeading, instruction.input)
  form.append(sourceList, modeField, outputHint, linkRow, linkWarning, snapshotText, snapshotDetails,
    projectHint, automationSpecs, requirementsSection, manual.wrapper,
    skillRow, skillDescription, composition, instructionSection, outputPath.wrapper, targetField,
    el('p', 'muted generation-hint', '五种来源可独立多选，按所选来源组合 Skill，统一合并测试点、去重和评审。新项目按“项目 → 分类目录 → 单用例脚本”保存。探索、准确重放、原始证据与逐条终态核验在测试轮次后处理。'),
    feedback.node)
  generationDetails.append(form)
  const streamDetails = el('details', 'ai-stream card')
  streamDetails.open = true
  const stream = el('pre', 'stream-output')
  stream.setAttribute('role', 'log')
  stream.setAttribute('aria-label', 'AI 实时输出')
  streamDetails.append(el('summary', null, 'AI 实时输出'), stream)
  let busy = false
  let probing = false
  let saving = false
  let readingFile = false
  let cancelled = false
  let activeId = ''
  let snapshot = null
  let snapshotUrl = ''
  let skillsKey = null
  let skillChosen = false
  let skillDescriptions = new Map()
  let lastAttempt = null
  let lastBatchRequest = null
  let repairAttempted = false
  const review = createProjectReview({ runner, onOpen, canRepair: () => !repairAttempted,
    onBusy(value) { saving = value; sync() }, onRepair: repairBatch })
  const singleProposal = createProposal({ runner, refresh: runner.refreshProject, mode: 'generate',
    onBusy(value) { saving = value; sync() } })
  const updateProposal = createProposal({
    runner, refresh: runner.refreshProject, mode: 'adjust',
    onBusy(value) { saving = value; sync() },
    onOverlay: value => runner.setOverride(value.specPath, value),
    hasOverlay: spec => Boolean(runner.getOverride(spec)),
    rerun: target => runner.rerun(target),
  })
  root.append(generationDetails, streamDetails, review.root, singleProposal.root, updateProposal.root)

  function selectedSources() { return [...checks].filter(([, input]) => input.checked).map(([id]) => id) }
  function project() { return runner.getContext().project || '' }
  function selectedProjectSpecs() { return [...automationSpecs.querySelectorAll('input:checked')].map(input => input.value) }
  function selectedTarget() { return runner.getCases().find(item => `${item.spec}\n${item.test}` === targets.value) }
  function visible(field, show) { field.wrapper.hidden = !show }

  function renderAutomationSources() {
    const info = runner.getContext()
    const previous = new Set(selectedProjectSpecs())
    automationSpecs.replaceChildren()
    automationSpecs.append(el('p', 'muted', '选择现有自动化测试用例作为生成依据。'))
    if (!info.specs?.length) {
      automationSpecs.append(el('p', 'muted', '请先在左侧打开项目。'))
      return
    }
    for (const spec of info.specs) {
      const input = el('input')
      input.type = 'checkbox'
      input.value = spec
      input.checked = previous.has(spec)
      const label = el('label', 'check-label')
      label.append(input, el('code', null, spec))
      automationSpecs.append(label)
    }
  }

  function renderTargets() {
    const previous = targets.value
    targets.replaceChildren(option('', '选择一条已运行用例'))
    for (const item of runner.getCases()) targets.append(option(`${item.spec}\n${item.test}`, `${item.test} · ${item.spec}`))
    if ([...targets.options].some(item => item.value === previous)) targets.value = previous
  }

  function sync() {
    const locked = busy || probing || saving || readingFile || snapshotEditor.isEditing()
    const context = runner.getContext()
    resetButton.disabled = locked || context.running || context.pageBusy
    certificate.setBusy(locked)
    snapshotEditor.sync(busy || probing || saving || readingFile)
    const sources = selectedSources()
    const needsProject = sources.some(source => ['project', 'tests'].includes(source)) || !projectMode(mode.value)
    const hasProject = Boolean(project())
    const link = sources.includes('link')
    visible(url, link)
    linkRow.hidden = !link
    linkWarning.hidden = !link
    probe.hidden = !link
    certificate.root.hidden = !link
    snapshotText.hidden = !link || !snapshotText.textContent
    snapshotDetails.hidden = !link || !snapshot
    projectHint.hidden = !needsProject
    projectHint.textContent = hasProject ? `当前项目：${project()}` : '此来源或输出方式需要先在左侧打开本地项目。'
    automationSpecs.hidden = !sources.includes('tests')
    requirementsSection.hidden = !sources.includes('requirements')
    manual.wrapper.hidden = !sources.includes('manual')
    skillRow.hidden = mode.value === 'update'
    skillField.hidden = mode.value === 'update'
    refresh.hidden = mode.value === 'update'
    skillDescription.hidden = mode.value === 'update'
    skillDescription.textContent = skillDescriptions.get(skill.value) || ''
    composition.textContent = `组合：${['test-case-design', ...sources.map(source => SOURCE_SKILLS[source]), ...automationSkills].join(' + ')}${mode.value === 'update' ? '（用于所选依据的提取与评审）' : ''}`
    visible(outputPath, mode.value === 'single')
    targetField.hidden = mode.value !== 'update'
    const target = mode.value !== 'update' || Boolean(selectedTarget())
    outputHint.hidden = !projectMode(mode.value)
    outputHint.textContent = '按功能类别建立目录，例如 cypress/e2e/login/required-fields.cy.js。每个脚本仅一条用例，并包含独立运行所需的前置步骤、钩子和断言。多个分类目录组成一个独立项目，审阅后保存。'
    submit.textContent = projectMode(mode.value) ? '探测并生成项目用例'
      : mode.value === 'single' ? '生成单个规格' : '生成更新方案'
    submit.disabled = locked || !sources.length || (needsProject && !hasProject) || !target || (mode.value !== 'update' && !skill.value)
    cancel.disabled = !busy || cancelled || !activeId
    recovery.sync(locked, !submit.disabled)
    for (const input of [mode, url.input, probe, skill, refresh, instruction.input, outputPath.input, targets, file.input, chooseFile,
      requirements.input, manual.input, ...sourceList.querySelectorAll('input'), ...automationSpecs.querySelectorAll('input')]) input.disabled = locked
    review.sync(locked)
    singleProposal.sync(locked)
    updateProposal.sync(locked)
  }

  async function loadSkills(force = false) {
    const selectedProject = project()
    const key = selectedProject || ''
    if (!force && skillsKey === key) return
    try {
      const skills = await call('ai_skills', { project: selectedProject })
      if (selectedProject !== project()) return
      const previous = skill.value
      skill.replaceChildren(option('', '选择一个 Skill'))
      skillDescriptions = new Map(skills.map(entry => [entry.path || entry.filePath, entry.description || '']))
      const hasCommon = skills.some(item => item.name === 'test-case-design')
      for (const entry of skills.filter(item => ![...internalSkills, ...Object.values(SOURCE_SKILLS).filter(name => hasCommon || name !== 'code-test-design')].includes(item.name))) skill.append(option(entry.path || entry.filePath, entry.name))
      const exists = [...skill.options].some(item => item.value === previous)
      const defaultSkill = skills.find(item => item.name === 'test-case-design') || skills.find(item => item.name === 'code-test-design')
      skill.value = skillChosen && exists ? previous : defaultSkill?.path || defaultSkill?.filePath || ''
      skillsKey = key
      await review.loadDirectory(force)
    } catch (error) { feedback.set(error, 'bad') }
    finally { sync() }
  }

  async function readPage() {
    recovery.invalidate()
    const address = url.input.value.trim()
    let parsed
    try { parsed = new URL(address) } catch { throw new Error('请填写有效的 HTTP(S) 页面链接') }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('请填写 HTTP(S) 页面链接')
    snapshot = null; snapshotUrl = ''; snapshotDetails.hidden = true
    snapshotText.textContent = '正在探测页面…'
    snapshotText.hidden = false
    try {
      const value = await call('probe_page_url', { url: address, ignoreCertificateErrors: certificate.input.checked })
      snapshot = typeof value === 'string' ? JSON.parse(value) : value
      if (!snapshot?.html?.trim()) throw new Error('页面未返回可读取内容，请确认链接已加载。')
      snapshotUrl = address
      const loading = snapshot.readyState === 'interactive' ? '（正文已就绪，部分资源仍在加载）' : ''
      snapshotText.textContent = `已探测：${snapshot.title || '页面'} · ${snapshot.url}${loading}`
      snapshotEditor.setContent(JSON.stringify(snapshot, null, 2))
      snapshotDetails.hidden = false
      return snapshot
    } catch (error) {
      snapshot = null; snapshotUrl = ''; snapshotEditor.setContent(''); snapshotDetails.hidden = true
      snapshotText.textContent = '页面探测失败，请查看下方错误并重试。'
      throw error
    }
  }

  function applySnapshot(text) {
    const value = parsePageSnapshot(text)
    recovery.invalidate()
    snapshot = value
    snapshotUrl = url.input.value.trim()
    snapshotText.textContent = `探测结果已修改：${value.title || '页面'} · ${value.url}`
    feedback.set('已保存修改后的页面依据，后续生成将使用此内容。', 'ok')
    return JSON.stringify(value, null, 2)
  }

  async function probePage() {
    if (busy || probing || saving || readingFile || snapshotEditor.isEditing()) return
    probing = true; sync()
    try { await readPage(); feedback.set('页面已探测，可用于生成或更新用例。', 'ok') }
    catch (error) { snapshot = null; snapshotUrl = ''; feedback.set(error, 'bad') }
    finally { probing = false; sync() }
  }

  function resetGeneration() {
    if (resetButton.disabled) return
    for (const input of [url.input, instruction.input, requirements.input, manual.input, file.input]) input.value = ''
    updateFileName()
    for (const input of [...checks.values(), ...automationSpecs.querySelectorAll('input')]) input.checked = false
    mode.value = 'grouped'; targets.value = ''
    outputPath.input.value = 'cypress/e2e/generated/generated-case.cy.js'
    snapshot = null; snapshotUrl = ''; snapshotText.textContent = ''
    snapshotEditor.setContent(''); snapshotDetails.open = false
    stream.textContent = ''; feedback.set()
    if (lastAttempt) void call('ai_cancel',{id:lastAttempt.request.id}).catch(() => {})
    lastAttempt = null; recovery.clear()
    lastBatchRequest = null; repairAttempted = false; cancelled = false; activeId = ''
    review.clear(); singleProposal.clear(); updateProposal.clear()
    generationDetails.open = true; streamDetails.open = true
    sync()
  }

  function collapseGeneration() { generationDetails.open = false; streamDetails.open = false }

  function addStreamText(text) {
    if (!text) return
    stream.textContent = (stream.textContent + text).slice(-200000)
    stream.scrollTop = stream.scrollHeight
  }

  async function sendGeneration(command, request, requestMode, target) {
    lastAttempt = {command,request,requestMode,target}
    recovery.begin(request.id)
    const result = await call(command,{request})
    if (cancelled) return
    if (request.project !== project()) throw new Error('项目已改变，请重新生成。')
    if (projectMode(requestMode)) {
      review.show(result)
      feedback.set(result.validation?.ok ? '项目用例已生成，请审阅文件后保存。' : '项目规格未通过语法检查；请修复规格后再保存。', result.validation?.ok ? 'ok' : 'bad')
    } else if (requestMode === 'single') {
      singleProposal.show(result,{project:request.project,target:null})
      feedback.set('单规格方案已生成，请审阅差异后应用。','ok')
    } else {
      updateProposal.show(result,{project:request.project,target})
      feedback.set('用例更新方案已生成；审阅后将在当前会话覆盖运行。','ok')
    }
    recovery.clear(); lastAttempt = null
    collapseGeneration()
  }

  async function continueGeneration(resumeToken) {
    if (busy || probing || saving || readingFile || snapshotEditor.isEditing() || !lastAttempt) return
    if (lastAttempt.request.project !== project()) return feedback.set('项目已改变，请重试生成。','bad')
    busy=true;cancelled=false
    activeId=Array.from(crypto.getRandomValues(new Uint8Array(16)),byte => byte.toString(16).padStart(2,'0')).join('')
    const attempt=lastAttempt
    recovery.begin(activeId)
    streamDetails.open=true;generationDetails.open=true
    addStreamText('\n—— 继续原任务（不重新读取项目）——\n')
    sync()
    try {
      feedback.set('正在接着原会话整理完整提案…')
      await sendGeneration(attempt.command,{id:activeId,resumeToken,project:attempt.request.project},attempt.requestMode,attempt.target)
    } catch (error) {recovery.fail();feedback.set(cancelled ? 'AI 已取消。' : error,'bad')}
    finally {busy=false;activeId='';sync()}
  }

  async function repairBatch(value) {
    if (busy || saving || readingFile || snapshotEditor.isEditing() || repairAttempted || !lastBatchRequest) return
    const repairIssues = (value.validation?.files || []).filter(file => !file.ok)
      .map(file => ({ path: file.path, error: file.error || '规格未通过运行器语法检查' }))
    if (!repairIssues.length) return
    busy = true
    cancelled = false
    repairAttempted = true
    activeId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
    stream.textContent = ''
    streamDetails.open = true
    sync()
    try {
      feedback.set('正在根据运行器校验错误修复规格…')
      await sendGeneration('ai_project_generate',{...lastBatchRequest,id:activeId,repairIssues},'batch',null)
    } catch (error) { recovery.fail(); feedback.set(cancelled ? 'AI 已取消。' : error, 'bad') }
    finally { if (cancelled) feedback.set('AI 已取消。'); busy = false; activeId = ''; sync() }
  }

  subscribe('ai-event', event => {
    if (cancelled) return
    recovery.event(event)
    if (event.type === 'error') sync()
    if (event.id !== activeId || cancelled) return
    const text = event.type === 'model' ? `实际模型：${event.provider} / ${event.model}\n`
      : event.type === 'tool_execution_start' ? `读取：${event.path || event.toolName}\n` : event.text || ''
    addStreamText(text)
    if (['finalizing', 'repairing'].includes(event.type)) feedback.set(text)
  }, error => feedback.set(error, 'bad'))

  function updateFileName() {
    const name = file.input.files?.[0]?.name || ''
    fileName.textContent = name || '未选择文件'
    fileName.title = name
  }
  file.input.addEventListener('change', async () => {
    if (busy || probing || saving || readingFile || snapshotEditor.isEditing()) return
    const selected = file.input.files?.[0]
    updateFileName()
    if (!selected) return
    if (selected.size > REQUIREMENTS_FILE_BYTES) { feedback.set(`需求文档超过本地解析文件上限 ${REQUIREMENTS_FILE_MIB} MiB，请拆分附件后重试。`, 'bad'); file.input.value = ''; updateFileName(); return }
    recovery.invalidate()
    readingFile = true; sync()
    try {
      let text, warnings=[]
      if (/\.(docx?|html?)$/i.test(selected.name)) {
        const content=await new Promise((resolve,reject)=>{
          const reader=new FileReader()
          reader.onload=()=>resolve(String(reader.result).split(',')[1])
          reader.onerror=()=>reject(new Error('无法读取需求文档'))
          reader.readAsDataURL(selected)
        })
        const parsed=await call('ai_requirements_parse',{request:{name:selected.name,content}})
        text=parsed.text; warnings=parsed.warnings || []
      } else {
        if (!/\.(txt|text|md|markdown|json)$/i.test(selected.name)) throw new Error('不支持此需求文档格式')
        text=await selected.text()
      }
      if (typeof text !== 'string' || !text.trim()) throw new Error('需求文档正文为空')
      if (text.length > REQUIREMENTS_TEXT_CHARS) throw new Error(REQUIREMENTS_TEXT_ERROR)
      requirements.input.value = text
      feedback.set(`已读取需求文档：${selected.name}${warnings.length?'；'+warnings.join('；'):''}`, 'ok')
    } catch (error) { feedback.set(error, 'bad') }
    finally { readingFile = false; sync() }
  })
  skill.addEventListener('change', () => { skillChosen = true; sync() })
  mode.addEventListener('change', () => {
    if (mode.value === 'update') checks.get('tests').checked = true
    renderAutomationSources(); renderTargets(); sync()
  })
  targets.addEventListener('change', sync)
  url.input.addEventListener('input', () => {
    snapshot = null; snapshotUrl = ''; snapshotDetails.hidden = true; snapshotText.textContent = ''; sync()
  })
  certificate.onChange(() => {
    recovery.invalidate()
    snapshot = null; snapshotUrl = ''; snapshotDetails.hidden = true; snapshotText.textContent = ''; sync()
  })
  checks.get('link').addEventListener('change', sync)
  checks.get('project').addEventListener('change', sync)
  checks.get('tests').addEventListener('change', () => { renderAutomationSources(); renderTargets(); sync() })
  checks.get('requirements').addEventListener('change', sync)

  function clearValidation(event) {
    recovery.invalidate(); sync()
    if (event.target === file.input) return
    if (!busy && !probing && !saving && !readingFile && feedback.node.classList.contains('bad')) feedback.set()
  }
  form.addEventListener('input', clearValidation)
  form.addEventListener('change', clearValidation)

  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (busy || probing || saving || readingFile || snapshotEditor.isEditing()) return
    const sources = selectedSources()
    if (!sources.length) return feedback.set('请至少选择一个生成依据。', 'bad')
    const selectedProject = project()
    const needsProject = sources.some(value => ['project', 'tests'].includes(value)) || !projectMode(mode.value)
    if (needsProject && !selectedProject) return feedback.set('请先在左侧打开本地项目。', 'bad')
    const requirementsText = sources.includes('requirements') ? requirements.input.value.trim() : ''
    if (sources.includes('requirements') && !requirementsText) return feedback.set('请填写或上传需求文档。', 'bad')
    if (requirementsText.length > REQUIREMENTS_TEXT_CHARS) return feedback.set(REQUIREMENTS_TEXT_ERROR, 'bad')
    const manualText = sources.includes('manual') ? manual.input.value.trim() : ''
    if (sources.includes('manual') && !manualText) return feedback.set('请填写手动用例描述。', 'bad')
    const automationSelection = sources.includes('tests') ? selectedProjectSpecs() : []
    if (sources.includes('tests') && !automationSelection.length) return feedback.set('请至少选择一个自动化测试用例。', 'bad')
    if (mode.value === 'update' && (!sources.includes('tests') || !selectedTarget())) return feedback.set('更新用例需要选择现有自动化测试依据和一条已运行用例。', 'bad')
    if (mode.value !== 'update' && !skill.value) return feedback.set('请先选择一个 Skill；可在设置中添加搜索路径。', 'bad')
    const requestMode = mode.value
    const target = requestMode === 'update' ? selectedTarget() : null
    busy = true; cancelled = false; repairAttempted = false; lastBatchRequest = null; lastAttempt = null; recovery.clear()
    review.clear(); singleProposal.clear(); updateProposal.clear(); stream.textContent = ''
    generationDetails.open = true; streamDetails.open = true; sync()
    try {
      let pageContext = null
      if (sources.includes('link')) {
        if (!url.input.value.trim()) throw new Error('请填写页面链接。')
        pageContext = snapshot && snapshotUrl === url.input.value.trim() ? snapshot : await readPage()
      }
      if (selectedProject !== project()) throw new Error('项目已改变，请重新生成。')
      activeId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
      sync()
      const userInstruction = instruction.input.value.trim() || (requestMode === 'update' ? '根据所选依据更新这条用例。' : '根据所选依据生成 ttt 测试用例。')
      const common = { id: activeId, sources, project: selectedProject,
        url: sources.includes('link') ? url.input.value.trim() : '', pageContext,
        requirementsText, manualText, automationSpecs: automationSelection, instruction: userInstruction }
      if (projectMode(requestMode)) {
        feedback.set('正在依据所选来源生成项目用例…')
        lastBatchRequest = { ...common, skillPath: skill.value, outputLayout: 'case-per-file' }
        await sendGeneration('ai_project_generate',lastBatchRequest,requestMode,target)
      } else if (requestMode === 'single') {
        feedback.set('正在生成单规格提案…')
        await sendGeneration('ai_generate',{...common,spec:outputPath.input.value.trim(),skillPath:skill.value},requestMode,target)
      } else {
        feedback.set('正在更新所选用例…')
        await sendGeneration('ai_adjust',{...common,spec:target.spec,test:target.test,skillPath:null,
          caseDescription:requirementsText || userInstruction,steps:target.steps.map(step => ({...step,description:''})),
          sourceOverride:runner.getOverride(target.spec)?.updated || null},requestMode,target)
      }
    } catch (error) { recovery.fail(); feedback.set(cancelled ? 'AI 已取消。' : error, 'bad') }
    finally { if (cancelled) feedback.set('AI 已取消。'); busy = false; activeId = ''; sync() }
  })

  renderAutomationSources()
  renderTargets()
  sync()
  return {
    root, resetButton, sync, loadSkills,
    refreshCases() { renderTargets(); sync() },
    projectChanged() { recovery.clear(); lastAttempt = null; skillsKey = null; renderAutomationSources(); renderTargets(); sync(); void loadSkills() },
  }
}
