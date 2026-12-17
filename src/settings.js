import { call, desktop } from './api.js'
import { open } from '@tauri-apps/plugin-dialog'
import { el, button, field, notice, option } from './ui.js'

export function createSettings({ onSaved }) {
  const root = el('section', 'workspace-view settings-view')
  root.hidden = true
  const heading = el('header', 'view-heading')
  heading.append(el('h1', null, '设置'), el('p', 'muted', '配置 Pi 模型、兼容接口和 Skill 搜索目录。'))
  const form = el('form', 'settings-form card')
  const provider = field('Provider', { placeholder: '例如 openai、anthropic' })
  const model = field('模型', { placeholder: '模型 ID' })
  const baseUrl = field('API Base URL（可选）', { type: 'url', placeholder: 'https://api.example.com/v1' })
  const maxOutput = field('模型输出 Token 上限（兼容接口）', { type: 'number', placeholder: '16384' })
  maxOutput.input.min = '256'; maxOutput.input.max = '65536'; maxOutput.input.step = '1'
  const tokenField = el('select')
  tokenField.setAttribute('aria-label','输出 Token 参数兼容方式')
  tokenField.append(option('auto','自动（跟随接口兼容检测）'),option('max_tokens','max_tokens'),option('max_completion_tokens','max_completion_tokens'))
  const tokenWrapper = el('label','form-field');tokenWrapper.append(el('span',null,'输出 Token 参数兼容方式'),tokenField)
  const apiKey = field('API Key', { type: 'password', placeholder: '填写新的 API Key' })
  apiKey.input.autocomplete = 'new-password'
  const keyHint = el('p', 'muted')
  const clearKey = el('input')
  clearKey.type = 'checkbox'
  const clearLabel = el('label', 'check-label')
  clearLabel.append(clearKey, el('span', null, '清除已保存的 API Key'))
  const skills = field('Skill 路径（每行一个文件或目录）', {
    tag: 'textarea', placeholder: '/path/to/skills\n/path/to/SKILL.md',
  })
  const directory = field('生成项目默认保存目录', { placeholder: '每批用例将在此目录下新建独立项目' })
  const pick = button('选择项目保存目录', async () => {
    try {
      if (!desktop) return feedback.set('浏览器模式请直接填写绝对目录路径。')
      const selected = await open({ directory: true, multiple: false, defaultPath: directory.input.value || undefined })
      if (typeof selected === 'string') { directory.input.value = selected; dirty = true }
    } catch (error) { feedback.set(error, 'bad') }
  })
  const save = button('保存设置', null, 'primary')
  save.type = 'submit'
  const feedback = notice()
  form.append(provider.wrapper, model.wrapper, baseUrl.wrapper, maxOutput.wrapper, tokenWrapper, apiKey.wrapper, keyHint,
    clearLabel, skills.wrapper, directory.wrapper, pick, save, feedback.node)
  root.append(heading, form)
  let dirty = false
  let loaded = false
  form.addEventListener('input', () => { dirty = true })

  function render(settings) {
    provider.input.value = settings.provider || ''
    model.input.value = settings.model || ''
    baseUrl.input.value = settings.baseUrl || ''
    maxOutput.input.value = String(settings.maxOutputTokens || 16384)
    tokenField.value = settings.maxTokensField || 'auto'
    apiKey.input.value = ''
    clearKey.checked = false
    keyHint.textContent = settings.hasApiKey
      ? 'API Key 已保存；留空保留现有密钥。密钥不会回传到界面。'
      : 'API Key 保存在本机设置中。也可使用 Pi 已配置的凭据。'
    skills.input.value = (settings.skillPaths || []).join('\n')
    directory.input.value = settings.projectsDirectory || ''
    dirty = false
  }

  async function load() {
    if (loaded || dirty) return
    save.disabled = true
    feedback.set('正在读取设置…')
    try {
      render(await call('ai_settings_get'))
      loaded = true
      feedback.set()
    } catch (error) { feedback.set(error, 'bad') }
    finally { save.disabled = false }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    save.disabled = true
    feedback.set('正在保存…')
    const settings = {
      provider: provider.input.value.trim(),
      model: model.input.value.trim(),
      baseUrl: baseUrl.input.value.trim(),
      maxOutputTokens: Number(maxOutput.input.value),
      maxTokensField: tokenField.value,
      skillPaths: skills.input.value.split('\n').map((value) => value.trim()).filter(Boolean),
      clearApiKey: clearKey.checked,
      projectsDirectory: directory.input.value.trim(),
    }
    if (apiKey.input.value.trim()) settings.apiKey = apiKey.input.value.trim()
    try {
      render(await call('ai_settings_save', { settings }))
      loaded = true
      feedback.set('设置已保存', 'ok')
      onSaved()
    } catch (error) { feedback.set(error, 'bad') }
    finally { save.disabled = false }
  })

  return { root, load }
}
