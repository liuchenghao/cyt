import { call, desktop } from './api.js'
import { open } from '@tauri-apps/plugin-dialog'
import { el, button, field, notice } from './ui.js'
import { diffLines } from './proposal-diff.js'

export function createConfigPackages({ onChanged, canChange = () => true, onBusyChange = () => {} }) {
  const root = el('section', 'card config-packages')
  root.append(el('h2', null, '配置包与插件'), el('p', 'muted', '导入仅供审阅；确认启用后在下一次 AI 任务生效。插件仅提供声明式 Skills、提示词和用例生成规则，不执行 JS、命令或直接改变 runner 权限。'))
  const feedback = notice(), status = el('p', 'muted config-package-status')
  const file = field('配置包 JSON 文件', { placeholder: '配置包文件的绝对路径' })
  const pick = button('选择配置包', async () => {
    try {
      if (!desktop) return feedback.set('浏览器模式请填写 JSON 文件的绝对路径。')
      const selected = await open({ multiple: false, filters: [{ name: '配置包', extensions: ['json'] }] })
      if (typeof selected === 'string') { file.input.value = selected; clearReview(); await preview() }
    } catch (error) { feedback.set(error, 'bad') }
  })
  const previewButton = button('预览配置包', preview)
  const refresh = button('刷新配置包', () => task(async () => {
    render(await call('ai_config_package_list'))
    if (canChange()) await onChanged()
  }))
  const rollback = button('回滚配置', () => {
    if (!window.confirm('恢复上一次配置包及插件开关状态？不修改本机 API Key 或项目文件。')) return
    return perform('ai_config_package_rollback', {}, '已回滚配置。')
  })
  const disable = button('停用配置包', () => {
    if (!window.confirm('停用当前配置包和全部插件，恢复本机基础设置？')) return
    return perform('ai_config_package_disable', {}, '配置包已停用。')
  })
  const exportButton = button('导出配置包', exportPackage)
  const actions = el('div', 'actions')
  actions.append(pick, previewButton, refresh, exportButton, disable, rollback)
  const versions = el('div', 'config-package-versions'), plugins = el('div', 'config-plugin-list')
  const reviewRoot = el('section', 'config-package-review'); reviewRoot.hidden = true
  const reviewTitle = el('h3'), reviewSummary = el('p', 'muted'), diff = el('pre', 'proposal-diff')
  const content = field('待启用配置包完整内容', { tag: 'textarea', rows: 12 }); content.input.readOnly = true
  content.input.setAttribute('aria-label', '待启用配置包完整内容')
  const route = el('input'); route.type = 'checkbox'
  const routeLabel = el('label', 'check-label certificate-warning')
  routeLabel.append(route, el('span', null, '我已核对提供商和 API 地址，允许下一次 AI 请求向这些目标使用本机/Pi 凭据。'))
  const apply = button('确认启用配置包', async () => {
    if (!review) return
    if (review.changesCredentialRoute && !route.checked) return feedback.set('请单独确认 AI 凭据的发送目标。', 'bad')
    if (!window.confirm('确认启用已审阅配置包及其中的插件？不执行包内代码，不构建、安装或修改项目源码。')) return
    await perform('ai_config_package_install', { reviewId: review.reviewId, sha256: review.sha256, allowCredentialRouting: route.checked }, '配置包已启用；后续 AI 任务使用新配置。')
  }, 'primary')
  reviewRoot.append(reviewTitle, reviewSummary, diff, content.wrapper, routeLabel, apply, button('取消配置包审阅', clearReview))
  const exported = field('导出配置包内容（不含 API Key 或私有路径字段）', { tag: 'textarea', rows: 10 })
  exported.input.readOnly = true; exported.wrapper.hidden = true
  exported.input.setAttribute('aria-label', '导出配置包内容')
  const download = button('保存导出 JSON', () => {
    const url = URL.createObjectURL(new Blob([exported.input.value], { type: 'application/json' }))
    const link = el('a'); link.href = url; link.download = 'ttt-config-package.json'; link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  })
  exported.wrapper.append(button('选择导出内容', () => { exported.input.focus(); exported.input.select() }), download)
  root.append(status, file.wrapper, actions, feedback.node, versions, plugins, reviewRoot, exported.wrapper)
  let review = null, busy = false, state = null
  file.input.addEventListener('input', clearReview)

  function clearReview() { review = null; reviewRoot.hidden = true; content.input.value = ''; diff.textContent = ''; route.checked = false }
  function sync() {
    for (const node of root.querySelectorAll('button')) node.disabled = busy
    disable.disabled = busy || (!state?.active && !state?.error)
    rollback.disabled = busy || !state?.canRollback
    apply.disabled = busy || !review
  }
  function render(data) {
    state = data
    status.textContent = data.error || (data.active ? `当前：${data.active.name} / ${data.active.id}@${data.active.version}。覆盖设置字段：${data.active.settingsKeys.join('、') || '无'}。` : '当前使用本机基础设置，未启用配置包。')
    versions.replaceChildren(el('h3', null, '本机版本（启用前需再次审阅）'))
    for (const item of data.installed) {
      const row = el('div', 'feedback-entry actions')
      row.append(el('span', 'muted', `${item.name} / ${item.id}@${item.version}`), button('审阅此版本', () => task(async () => showReview(await call('ai_config_package_review', { id: item.id, version: item.version })))))
      versions.append(row)
    }
    plugins.replaceChildren(el('h3', null, '当前包的声明式插件'))
    for (const item of data.active?.plugins || []) {
      const row = el('div', 'feedback-entry')
      row.append(el('p', 'muted', `${item.name} / ${item.id}@${item.version} · ${item.enabled ? '已启用' : '已停用'}`), el('p', 'muted', item.description), button(item.enabled ? '停用插件' : '启用插件', () => {
        if (!window.confirm(`${item.enabled ? '停用' : '启用'}插件 ${item.name}？仅影响下一次 AI 任务的参考数据和 Skill 列表。`)) return
        return perform('ai_config_plugin_toggle', { pluginId: item.id, enabled: !item.enabled }, '插件状态已更新。')
      }))
      plugins.append(row)
    }
    sync()
  }
  function showReview(data) {
    review = data; route.checked = false
    reviewTitle.textContent = `${data.package.name} / ${data.package.id}@${data.package.version}`
    reviewSummary.textContent = `变化范围：${data.diff.join('、') || '无内容变化'}。SHA256：${data.sha256}。尚未启用。提示词与规则不能覆盖审批和权限边界；新包将默认启用其中全部声明式插件。`
    const before = data.previous ? JSON.stringify(data.previous, null, 2) : ''
    const after = JSON.stringify(data.package, null, 2)
    diff.textContent = diffLines(before, after).map(line => `${line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '} ${line.text}`).join('\n') || '配置包内容未变化。'
    content.input.value = after; routeLabel.hidden = !data.changesCredentialRoute
    reviewRoot.hidden = false; sync(); content.input.focus()
    feedback.set('请核对差异和完整内容，确认后才会启用。')
  }
  async function task(action) {
    if (busy) return
    busy = true; onBusyChange(true); sync()
    try { await action() } catch (error) { feedback.set(error, 'bad') }
    finally { busy = false; onBusyChange(false); sync() }
  }
  async function preview() { await task(async () => showReview(await call('ai_config_package_preview', { path: file.input.value.trim() }))) }
  async function load() { await task(async () => { render(await call('ai_config_package_list')); feedback.set() }) }
  async function perform(command, args, message) {
    if (!canChange()) return feedback.set('设置有未保存的修改，请先保存后再切换配置包或插件。', 'bad')
    await task(async () => {
      const result = await call(command, args)
      clearReview(); render(result); exported.wrapper.hidden = true
      feedback.set(message, 'ok')
      await onChanged()
    })
  }
  async function exportPackage() {
    await task(async () => {
      const { content } = await call('ai_config_package_export')
      exported.input.value = content; exported.wrapper.hidden = false
      exported.input.focus(); exported.input.select()
      feedback.set('可保存 JSON，或复制完整内容。配置包中的文字由作者提供，分享前仍需检查其中是否包含私人信息。')
    })
  }
  return { root, load }
}
