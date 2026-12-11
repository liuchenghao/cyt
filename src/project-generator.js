import { call, subscribe } from './api.js'
import { el, button, field, notice, option } from './ui.js'
import { createProjectReview } from './project-review.js'

export function createProjectGenerator({ runner, onOpen }) {
  const root = el('div', 'ai-workbench project-generator')
  const form = el('form', 'ai-form card')
  const sourceLabel = el('label', 'form-field')
  const source = el('select', 'generation-source')
  source.append(option('url', '链接探测页面'), option('project', '本地链接 + 项目代码'))
  sourceLabel.append(el('span', null, '生成方式'), source)
  const url = field('目标页面链接', { type: 'url', placeholder: 'https://example.com 或 http://127.0.0.1:8888' })
  url.input.required = true
  const projectHint = el('p', 'muted')
  const probe = button('探测链接页面', probePage)
  const snapshotText = el('p', 'form-notice')
  const snapshotDetails = el('details', 'source-review')
  snapshotDetails.append(el('summary', null, '查看页面探测结果'))
  const snapshotOutput = el('pre', 'source-code')
  snapshotDetails.append(snapshotOutput)
  snapshotDetails.hidden = true
  const skillLabel = el('label', 'form-field')
  const skill = el('select', 'generation-skill')
  skillLabel.append(el('span', null, 'Skill'), skill)
  const refresh = button('刷新 Skills', () => loadSkills(true))
  const instruction = field('本批次用例生成要求', { tag: 'textarea', rows: 5, placeholder: '描述需要覆盖的页面流程、边界和断言；生成前会自动探测目标链接。' })
  instruction.input.required = true
  const submit = button('探测并生成项目用例', null, 'primary')
  submit.type = 'submit'
  const cancel = button('取消 AI', async () => {
    if (!activeId) return
    cancelled = true
    sync()
    try { await call('ai_cancel', { id: activeId }) }
    catch (error) { feedback.set(error, 'bad') }
  })
  const actions = el('div', 'actions')
  actions.append(submit, cancel)
  const feedback = notice()
  form.append(sourceLabel, url.wrapper, projectHint, probe, snapshotText, snapshotDetails,
    skillLabel, refresh, instruction.wrapper,
    el('p', 'muted', '链接探测会打开独立页面，无需先运行测试。每次生成的一批用例都会保存为独立项目。'), actions, feedback.node)
  const streamDetails = el('details', 'ai-stream card')
  streamDetails.open = true
  const stream = el('pre', 'stream-output')
  stream.setAttribute('role', 'log')
  streamDetails.append(el('summary', null, 'AI 实时输出'), stream)
  let busy = false
  let probing = false
  let saving = false
  let cancelled = false
  let activeId = ''
  let snapshot = null
  let snapshotUrl = ''
  let skillsKey = null
  let skillChosen = false
  const review = createProjectReview({ runner, onOpen, onBusy(value) { saving = value; sync() } })
  root.append(form, streamDetails, review.root)

  function project() { return source.value === 'project' ? runner.getContext().project : '' }
  function sync() {
    const locked = busy || probing || saving
    projectHint.textContent = source.value === 'project'
      ? project() ? `读取项目：${project()}` : '请在左侧打开本地项目，再结合页面链接生成。'
      : '直接探测链接生成，可独立于左侧运行项目使用。'
    submit.disabled = locked || (source.value === 'project' && !project()) || !skill.value
    cancel.disabled = !busy || cancelled || !activeId
    for (const input of [source, url.input, skill, instruction.input, refresh, probe]) input.disabled = locked
    review.sync(locked)
  }

  async function loadSkills(force = false) {
    const selectedProject = project()
    if (!force && skillsKey === selectedProject) return
    try {
      const skills = await call('ai_skills', { project: selectedProject })
      if (selectedProject !== project()) return
      const previous = skill.value
      skill.replaceChildren(option('', '选择一个 Skill'))
      for (const entry of skills) skill.append(option(entry.path || entry.filePath, entry.name))
      const exists = [...skill.options].some(item => item.value === previous)
      const defaultSkill = skills.find(item => item.name === 'code-test-design')
      skill.value = skillChosen && exists ? previous : defaultSkill?.path || defaultSkill?.filePath || ''
      skillsKey = selectedProject
      await review.loadDirectory(force)
    } catch (error) { feedback.set(error, 'bad') }
    finally { sync() }
  }

  skill.addEventListener('change', () => { skillChosen = true; sync() })
  source.addEventListener('change', () => { skillsKey = null; review.clear(); loadSkills(); sync() })
  url.input.addEventListener('input', () => {
    snapshot = null; snapshotUrl = ''; snapshotDetails.hidden = true; snapshotText.textContent = ''; review.clear()
  })

  async function readPage() {
    const address = url.input.value.trim()
    const parsed = new URL(address)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('请填写 HTTP(S) 页面链接')
    snapshotText.textContent = '正在加载链接并探测页面…'
    const value = await call('probe_page_url', { url: address })
    snapshot = typeof value === 'string' ? JSON.parse(value) : value
    if (!snapshot?.html?.trim()) throw new Error('页面未返回可读取内容，请确认链接已加载。')
    snapshotUrl = address
    snapshotText.textContent = `已探测：${snapshot.title || '页面'} · ${snapshot.url}`
    snapshotOutput.textContent = JSON.stringify(snapshot, null, 2)
    snapshotDetails.hidden = false
    return snapshot
  }

  async function probePage() {
    if (busy || probing || saving) return
    probing = true; sync()
    try { await readPage(); feedback.set('页面已探测，可填写要求并生成本批次用例。', 'ok') }
    catch (error) { snapshot = null; snapshotUrl = ''; feedback.set(error, 'bad') }
    finally { probing = false; sync() }
  }

  subscribe('ai-event', event => {
    if (event.id !== activeId || cancelled) return
    const text = event.type === 'model' ? `实际模型：${event.provider} / ${event.model}\n`
      : event.type === 'tool_execution_start' ? `读取：${event.path || event.toolName}\n` : event.text || ''
    if (text) { stream.textContent = (stream.textContent + text).slice(-200000); stream.scrollTop = stream.scrollHeight }
    if (['finalizing', 'repairing'].includes(event.type)) feedback.set(text)
  }, error => feedback.set(error, 'bad'))

  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (busy || probing || saving) return
    if (!instruction.input.value.trim() || !skill.value) return feedback.set('请填写生成要求并选择 Skill。', 'bad')
    if (source.value === 'project' && !project()) return feedback.set('请先打开本地项目。', 'bad')
    const selectedProject = project()
    busy = true; cancelled = false; review.clear(); stream.textContent = ''; sync()
    try {
      if (!snapshot || snapshotUrl !== url.input.value.trim()) await readPage()
      if (source.value === 'project' && selectedProject !== project()) throw new Error('项目已改变，请重新生成。')
      activeId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
      sync()
      feedback.set('正在依据页面证据和 Skill 生成项目用例…')
      const result = await call('ai_project_generate', { request: {
        id: activeId, source: source.value, url: url.input.value.trim(), project: selectedProject,
        instruction: instruction.input.value.trim(), skillPath: skill.value, pageContext: snapshot,
      } })
      if (!cancelled) { review.show(result); feedback.set('项目用例已生成，请审阅文件后保存。', 'ok') }
    } catch (error) { feedback.set(cancelled ? 'AI 已取消。' : error, 'bad') }
    finally { if (cancelled) feedback.set('AI 已取消。'); busy = false; activeId = ''; sync() }
  })

  sync()
  return { root, sync, loadSkills, projectChanged() { skillsKey = null; sync(); if (source.value === 'project') void loadSkills() } }
}
