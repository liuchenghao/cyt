import { call, desktop } from './api.js'
import { open } from '@tauri-apps/plugin-dialog'
import { el, button, field, notice, option } from './ui.js'
import { createConfigPackages } from './config-packages.js'

export function createSettings({ onSaved }) {
  const root = el('section', 'workspace-view settings-view')
  root.hidden = true
  const heading = el('header', 'view-heading')
  heading.append(el('h1', null, '设置'), el('p', 'muted', '配置 Pi 模型、兼容接口和 Skill 搜索目录。'))
  const cards = el('div', 'settings-cards')
  const form = el('form', 'settings-form card')
  const provider = { wrapper: el('div', 'form-field settings-provider'), input: el('select', 'settings-provider-select') }
  provider.input.id = 'settings-provider'
  provider.input.setAttribute('aria-label', '模型提供商')
  const providerLabel = el('label', null, '模型提供商')
  providerLabel.htmlFor = provider.input.id
  const providerChoices = [
    ['', '自动（使用 Pi 默认提供商）'], ['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['google', 'Google Gemini'],
    ['deepseek', 'DeepSeek'], ['moonshotai', 'Moonshot AI（Kimi）'], ['kimi-coding', 'Kimi Coding'], ['openai-codex', 'OpenAI Codex'],
    ['qwen-token-plan-cn', '通义千问（中国区编程套餐）'], ['minimax-cn', 'MiniMax（中国区）'], ['zai-coding-cn', '智谱（中国区编程套餐）'],
    ['openrouter', 'OpenRouter'], ['azure', 'Azure OpenAI'], ['xai', 'xAI'], ['ttt-custom', '自定义 OpenAI 兼容接口'],
  ]
  const model = field('模型', { placeholder: '模型 ID' })
  const baseUrl = field('API Base URL（可选）', { type: 'url', placeholder: 'https://api.example.com/v1' })
  const maxOutput = field('模型输出 Token 上限（兼容接口）', { type: 'number', placeholder: '16384' })
  maxOutput.input.min = '256'; maxOutput.input.step = '1'
  maxOutput.input.title = '至少256，不设业务最大值；实际输出额度由模型接口决定。'
  const requestTimeout = field('AI 请求超时（秒）', {type:'number',placeholder:'300'})
  requestTimeout.input.min='30';requestTimeout.input.step='1'
  requestTimeout.input.setAttribute('aria-label','AI 请求超时（秒）')
  const timeoutHint = el('p','muted','默认300秒，至少30秒，不设业务最大值。请输入安全整数；超时后可手动重试或继续。模型额度及网络服务限制仍由接口决定。')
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
  const providerHeading = el('div', 'settings-field-heading')
  providerHeading.append(providerLabel, save)
  provider.wrapper.append(providerHeading, provider.input)
  const directoryRow = el('div', 'settings-directory-row')
  directoryRow.append(directory.wrapper, pick)
  const feedback = notice()
  const overrideHint = el('p', 'muted')
  form.append(overrideHint, provider.wrapper, model.wrapper, baseUrl.wrapper, maxOutput.wrapper, tokenWrapper, requestTimeout.wrapper, timeoutHint, apiKey.wrapper, keyHint,
    clearLabel, skills.wrapper, directoryRow, feedback.node)
  cards.append(form)
  root.append(heading, cards)
  let dirty = false
  let loaded = false
  let managedKeys = new Set()
  let settingsBusy = false, configBusy = false
  const packages = createConfigPackages({ canChange: () => !dirty && !settingsBusy, onBusyChange(value) { configBusy = value; syncDisabled() }, async onChanged() {
    loaded = false
    try {
      const value = await call('ai_settings_get')
      if (dirty) feedback.set('配置状态已切换；填写中的设置已保留，请核对后保存。')
      else { render(value); loaded = true }
      onSaved()
    } catch (error) { feedback.set(`配置状态已切换，但设置刷新失败：${error}。请刷新或重新打开设置页。`, 'bad') }
  } })
  cards.append(packages.root)
  form.addEventListener('input', () => { dirty = true })

  function syncDisabled() {
    for (const input of form.querySelectorAll('input, select, textarea, button')) input.disabled = settingsBusy || configBusy
    for (const [key, input] of [['provider',provider.input],['model',model.input],['baseUrl',baseUrl.input],['maxOutputTokens',maxOutput.input],['maxTokensField',tokenField]]) if (managedKeys.has(key)) input.disabled = true
  }
  function render(settings) {
    managedKeys = new Set(settings.configSettingsKeys || [])
    syncDisabled()
    overrideHint.textContent = settings.configPackageError || (managedKeys.size ? `配置包覆盖：${[...managedKeys].join('、')}。这些字段由包管理；停用配置包后可编辑本机基础值。密钥和私有路径不由包管理。` : '')
    const selectedProvider = settings.provider || ''
    provider.input.replaceChildren(...providerChoices.map(([id, label]) => option(id, label)))
    if (!providerChoices.some(([id]) => id === selectedProvider)) provider.input.append(option(selectedProvider, `已保存的提供商（${selectedProvider}）`))
    provider.input.value = selectedProvider
    model.input.value = settings.model || ''
    baseUrl.input.value = settings.baseUrl || ''
    maxOutput.input.value = String(settings.maxOutputTokens || 16384)
    tokenField.value = settings.maxTokensField || 'auto'
    requestTimeout.input.value = String(settings.requestTimeoutSeconds || 300)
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
    await packages.load()
    if (loaded || dirty) return
    settingsBusy = true; syncDisabled()
    feedback.set('正在读取设置…')
    try {
      render(await call('ai_settings_get'))
      loaded = true
      feedback.set()
    } catch (error) { feedback.set(error, 'bad') }
    finally { settingsBusy = false; syncDisabled() }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (settingsBusy || configBusy) return
    settingsBusy = true; syncDisabled()
    feedback.set('正在保存…')
    const settings = {
      provider: provider.input.value.trim(),
      model: model.input.value.trim(),
      baseUrl: baseUrl.input.value.trim(),
      maxOutputTokens: Number(maxOutput.input.value),
      maxTokensField: tokenField.value,
      requestTimeoutSeconds: Number(requestTimeout.input.value),
      skillPaths: skills.input.value.split('\n').map((value) => value.trim()).filter(Boolean),
      clearApiKey: clearKey.checked,
      projectsDirectory: directory.input.value.trim(),
    }
    for (const key of managedKeys) delete settings[key]
    if (apiKey.input.value.trim()) settings.apiKey = apiKey.input.value.trim()
    try {
      render(await call('ai_settings_save', { settings }))
      loaded = true
      feedback.set('设置已保存', 'ok')
      onSaved()
    } catch (error) { feedback.set(error, 'bad') }
    finally { settingsBusy = false; syncDisabled() }
  })

  return { root, load }
}
