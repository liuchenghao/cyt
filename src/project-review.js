import { open } from '@tauri-apps/plugin-dialog'
import { call, desktop } from './api.js'
import { el, button, field, notice } from './ui.js'
import { createSourceEditor, linkSourceLines } from './source-editor.js'
import { createArtifactsView } from './artifacts-view.js'

export function createProjectReview({ runner, onOpen, onBusy, onRepair, canRepair = () => true }) {
  const root = el('details', 'project-proposal card')
  root.hidden = true
  root.append(el('summary', null, '审阅本批次项目'))
  const body = el('div', 'project-review-content')
  const summary = el('p', 'proposal-summary')
  const layout = el('p', 'muted project-output-layout')
  const validation = el('p', 'form-notice')
  const files = el('div', 'project-files')
  const artifacts = createArtifactsView('项目文档与流程图')
  artifacts.root.open = true
  const name = field('本批次项目名称')
  const destination = { wrapper: el('div', 'form-field project-destination'), input: el('input') }
  destination.input.id = 'project-save-directory'
  destination.input.type = 'text'
  destination.input.placeholder = '在此目录下为本批次新建独立项目文件夹'
  const destinationLabel = el('label', null, '项目保存目录')
  destinationLabel.htmlFor = destination.input.id
  const pick = button('选择保存目录', async () => {
    try {
      if (!desktop) return feedback.set('浏览器模式请在左侧填写绝对目录路径。')
      const selected = await open({ directory: true, multiple: false, defaultPath: destination.input.value || undefined })
      if (typeof selected === 'string') destination.input.value = selected
    } catch (error) { feedback.set(error, 'bad') }
  })
  const save = button('保存为独立项目', saveProject, 'primary')
  const prepare = button('生成 / 刷新项目文档',async()=>{
    if(prepare.disabled)return
    saving=true;reportBusy()
    try {show(await call('ai_project_prepare',{request:{projectId:proposal.projectId}}),{preserve:true})}
    catch(error){feedback.set(error,'bad')}
    finally {saving=false;reportBusy()}
  })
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
  actions.append(save, prepare, repair, openProject)
  const heading = el('div', 'project-destination-heading')
  heading.append(destinationLabel, actions)
  const directoryRow = el('div', 'project-destination-row')
  directoryRow.append(destination.input, pick)
  destination.wrapper.append(heading, directoryRow)
  body.append(summary, layout, validation, files, artifacts.root, name.wrapper, destination.wrapper, feedback.node)
  root.append(body)
  let proposal = null
  let savedPath = ''
  let saving = false
  let locked = false
  let settingsLoaded = false
  let editors = []

  function isEditing() { return editors.some(editor => editor.isEditing()) }
  function reportBusy() { onBusy(saving || isEditing()); sync() }
  function sync(value = locked) {
    locked = value
    save.disabled = locked || saving || isEditing() || !proposal?.validation?.ok || Boolean(savedPath)
    repair.disabled = locked || saving || isEditing() || !canRepair()
    prepare.disabled=locked||saving||isEditing()||!proposal?.validation?.ok||Boolean(savedPath)
    openProject.disabled = locked || saving || isEditing() || runner.getContext().running
    for (const input of [name.input, destination.input, pick]) input.disabled = locked || saving || isEditing() || Boolean(savedPath)
    for (const editor of editors) editor.sync(Boolean(savedPath) || saving || (locked && !editor.isEditing()))
  }

  async function loadDirectory(force = false) {
    if (settingsLoaded && !force) return
    try {
      const settings = await call('ai_settings_get')
      if (!destination.input.value || force) destination.input.value = settings.projectsDirectory || ''
      settingsLoaded = true
    } catch (error) { feedback.set(error, 'bad') }
  }

  function show(value, { preserve = false } = {}) {
    const expanded = new Set(preserve ? editors.filter(editor => editor.root.open).map(editor => editor.path) : [])
    proposal = value
    savedPath = ''
    root.hidden = false
    if (!preserve) root.open = true
    summary.textContent = value.summary
    layout.hidden = value.outputLayout !== 'case-per-file'
    layout.textContent = layout.hidden ? '' : '输出方式：每个用例一个脚本，每类用例一个目录；每个脚本包含一条独立用例及必要钩子。'
    if (!preserve) name.input.value = `${(value.projectName || '测试项目').replace(/[^\p{L}\p{N}._ -]/gu, '-').slice(0, 60)}-${value.projectId.slice(0, 8)}`
    repair.hidden = value.validation?.ok !== false
    const checks = value.validation?.files || []
    validation.className = `form-notice ${value.validation?.ok ? 'ok' : 'bad'}`
    validation.textContent = value.validation?.ok
      ? `语法检查通过：${checks.length} 个用例脚本，${checks.reduce((n, file) => n + (file.tests?.length || 0), 0)} 条用例。`
      : '规格未通过运行器语法检查。'
    files.replaceChildren()
    editors = value.files.map(file => {
      const error = checks.find(check => !check.ok && check.path === file.path)?.error || ''
      const editor = createSourceEditor({ title: file.path, content: file.content, error,
        editable: file.path.includes('.cy.'), onEditing: reportBusy,
        onSave: content => updateFile(file.path, content) })
      editor.path = file.path
      editor.root.dataset.path = file.path
      editor.root.open = expanded.has(file.path)
      files.append(editor.root)
      return editor
    })
    if (!value.validation?.ok && checks.some(check => !check.ok)) {
      validation.replaceChildren()
      for (const check of checks.filter(check => !check.ok)) {
        const row = el('span', null, check.error)
        const editor = editors.find(item => item.path === check.path)
        if (editor) linkSourceLines(row, check.path, editor.lineCount, editor.showLine)
        if (validation.childNodes.length) validation.append('\n')
        validation.append(`${check.path}：`, row)
      }
    }
    openProject.hidden = true
    artifacts.show(value.artifacts || [],'',value.artifactError || '')
    feedback.set(value.artifactError ? `文档生成失败，可点击“生成 / 刷新项目文档”重试：${value.artifactError}` : '可编辑规格；用例文档、PNG/Markdown 流程图和 XMind 会随项目保存。',value.artifactError?'bad':'')
    void loadDirectory()
    sync()
  }

  async function updateFile(path, content) {
    if (!content.trim() || content.length > 1024 * 1024 || content.includes('\0')
      || new TextEncoder().encode(content).byteLength > 1024 * 1024) throw new Error('规格内容为空、包含 NUL 或超过 1 MiB。')
    saving = true; reportBusy()
    try {
      const result = await call('ai_project_update', { request: { projectId: proposal.projectId, files: [{ path, content }] } })
      show(result, { preserve: true })
      feedback.set(result.validation?.ok ? '规格修改已通过语法检查，可以保存项目。' : '规格修改已保留为草案，但未通过语法检查；请继续编辑修正后保存。', result.validation?.ok ? 'ok' : 'bad')
      return content
    } finally { saving = false; reportBusy() }
  }

  async function saveProject() {
    if (save.disabled) return
    if (!destination.input.value.trim() || !name.input.value.trim()) return feedback.set('请填写项目名称与保存目录。', 'bad')
    saving = true; reportBusy()
    feedback.set('正在保存独立项目…')
    try {
      const result = await call('ai_project_save', { request: { projectId: proposal.projectId,
        destination: destination.input.value.trim(), projectName: name.input.value.trim() } })
      savedPath = result.projectPath
      artifacts.show(proposal.artifacts || [],savedPath)
      feedback.set(`已保存：${savedPath}（含用例文档、流程图和 XMind）`, 'ok')
      openProject.hidden = false
    } catch (error) { feedback.set(error, 'bad') }
    finally { saving = false; reportBusy() }
  }

  return { root, show, sync, loadDirectory, clear() {
    proposal = null; savedPath = ''; editors = []
    root.hidden = true; root.open = false; repair.hidden = true; openProject.hidden = true
    name.input.value = ''; summary.textContent = ''; layout.textContent = ''; layout.hidden = true; validation.textContent = ''; feedback.set()
    files.replaceChildren(); artifacts.clear(); sync()
  } }
}
