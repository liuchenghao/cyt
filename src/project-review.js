import { open } from '@tauri-apps/plugin-dialog'
import { call, desktop } from './api.js'
import { el, button, field, notice } from './ui.js'

export function createProjectReview({ runner, onOpen, onBusy, onRepair, canRepair = () => true }) {
  const root = el('section', 'project-proposal card')
  root.hidden = true
  const summary = el('p', 'proposal-summary')
  const validation = el('p', 'form-notice')
  const files = el('div', 'project-files')
  const name = field('本批次项目名称')
  const destination = field('项目保存目录', { placeholder: '在此目录下为本批次新建独立项目文件夹' })
  const pick = button('选择保存目录', async () => {
    try {
      if (!desktop) return feedback.set('浏览器模式请在上方填写绝对目录路径。')
      const selected = await open({ directory: true, multiple: false, defaultPath: destination.input.value || undefined })
      if (typeof selected === 'string') destination.input.value = selected
    } catch (error) { feedback.set(error, 'bad') }
  })
  const save = button('保存为独立项目', saveProject, 'primary')
  const repair = button('AI 修复规格语法', async () => {
    try { await onRepair?.(proposal) }
    catch (error) { feedback.set(error, 'bad') }
  })
  repair.hidden = true
  const openProject = button('打开项目运行', async () => {
    try { await runner.openProject(savedPath); onOpen() }
    catch (error) { feedback.set(error, 'bad') }
  })
  openProject.hidden = true
  const feedback = notice()
  const actions = el('div', 'actions')
  actions.append(save, repair, openProject)
  root.append(el('h3', null, '审阅本批次项目'), summary, validation, files,
    name.wrapper, destination.wrapper, pick, actions, feedback.node)
  let proposal = null
  let savedPath = ''
  let saving = false
  let locked = false
  let settingsLoaded = false

  function sync(value = locked) {
    locked = value
    save.disabled = locked || saving || !proposal?.validation?.ok || Boolean(savedPath)
    repair.disabled = locked || saving || !canRepair()
    openProject.disabled = locked || saving || runner.getContext().running
    for (const input of [name.input, destination.input, pick]) input.disabled = locked || saving || Boolean(savedPath)
  }

  async function loadDirectory(force = false) {
    if (settingsLoaded && !force) return
    try {
      const settings = await call('ai_settings_get')
      if (!destination.input.value || force) destination.input.value = settings.projectsDirectory || ''
      settingsLoaded = true
    } catch (error) { feedback.set(error, 'bad') }
  }

  function show(value) {
    proposal = value
    savedPath = ''
    root.hidden = false
    summary.textContent = value.summary
    name.input.value = `${(value.projectName || '测试项目').replace(/[^\p{L}\p{N}._ -]/gu, '-').slice(0, 60)}-${value.projectId.slice(0, 8)}`
    repair.hidden = value.validation?.ok !== false
    const checks = value.validation?.files || []
    validation.className = `form-notice ${value.validation?.ok ? 'ok' : 'bad'}`
    validation.textContent = value.validation?.ok
      ? `语法检查通过：${checks.length} 个规格，${checks.reduce((n, file) => n + file.tests.length, 0)} 条用例。`
      : checks.filter(file => !file.ok).map(file => `${file.path}：${file.error}`).join('\n') || '规格未通过运行器语法检查。'
    files.replaceChildren()
    for (const file of value.files) {
      const details = el('details', 'source-review')
      details.append(el('summary', null, file.path), el('pre', 'source-code', file.content))
      files.append(details)
    }
    openProject.hidden = true
    feedback.set('每批用例将保存为一个新项目，可修改本批次名称和保存目录。')
    void loadDirectory()
    sync()
  }

  async function saveProject() {
    if (save.disabled) return
    if (!destination.input.value.trim() || !name.input.value.trim()) return feedback.set('请填写项目名称与保存目录。', 'bad')
    saving = true
    onBusy(true)
    sync()
    feedback.set('正在保存独立项目…')
    try {
      const result = await call('ai_project_save', { request: { projectId: proposal.projectId,
        destination: destination.input.value.trim(), projectName: name.input.value.trim() } })
      savedPath = result.projectPath
      feedback.set(`已保存：${savedPath}`, 'ok')
      openProject.hidden = false
    } catch (error) { feedback.set(error, 'bad') }
    finally { saving = false; onBusy(false); sync() }
  }

  return { root, show, sync, loadDirectory, clear() { proposal = null; root.hidden = true; savedPath = ''; repair.hidden = true; sync() } }
}
