import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseFrontmatter } from '@earendil-works/pi-coding-agent'
import { atomicPrivateWrite, checkedPath, privateDirectory, privateRead, sha256 } from './feedback-safety.mjs'

const FORMAT = 'ttt.config-package'
const SETTINGS = ['provider', 'model', 'baseUrl', 'maxOutputTokens', 'maxTokensField']
const PROMPTS = ['system', 'generation', 'feedback']
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
const VERSION = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/
const MAX_BYTES = 1024 * 1024
const MAX_VERSIONS = 100

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
  return JSON.stringify(value)
}
function object(value, label, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).some(key => !keys.includes(key))) throw new Error(`${label} 格式无效或含不支持的字段`)
  return value
}
function text(value, label, max) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw new Error(`${label} 长度或类型无效`)
  return value
}
function identifier(value) {
  // Windows device names cannot become package or Skill directories.
  return typeof value === 'string' && ID.test(value) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(value) && !/[.]$/.test(value)
}
function version(value) { return typeof value === 'string' && value.length <= 80 && VERSION.test(value) && !value.endsWith('.') }
function prompts(value, label) {
  object(value, label, PROMPTS)
  return Object.fromEntries(PROMPTS.filter(key => value[key] !== undefined).map(key => [key, text(value[key], `${label}.${key}`, 12000)]))
}
function rules(value, label) {
  if (!Array.isArray(value) || value.length > 50) throw new Error(`${label} 必须是最多 50 条文字规则`)
  return value.map((item, index) => text(item, `${label}[${index}]`, 1200).trim()).filter(Boolean)
}
function skills(value, label) {
  if (!Array.isArray(value) || value.length > 30) throw new Error(`${label} 必须是最多 30 个 Skill`)
  const seen = new Set()
  return value.map((skill, index) => {
    object(skill, `${label}[${index}]`, ['id', 'content'])
    if (!identifier(skill.id) || seen.has(skill.id)) throw new Error(`${label} 含无效或重复的 Skill id`)
    seen.add(skill.id)
    const content = text(skill.content, `${label}.${skill.id}.content`, 128 * 1024)
    if (Buffer.byteLength(content) > 128 * 1024) throw new Error(`${label}.${skill.id} 不能超过 128 KiB`)
    const parsed = parseFrontmatter(content)
    if (typeof parsed.frontmatter?.name !== 'string' || !parsed.frontmatter.name.trim()) throw new Error(`${label}.${skill.id} 必须包含有名称的 Skill frontmatter`)
    return { id: skill.id, content }
  })
}
function plugin(value, index) {
  object(value, `plugins[${index}]`, ['id', 'version', 'name', 'description', 'prompts', 'runnerRules', 'skills'])
  if (!identifier(value.id) || !version(value.version) || typeof value.name !== 'string' || !value.name.trim()) throw new Error(`plugins[${index}] 标识无效`)
  return {
    id: value.id, version: value.version, name: text(value.name.trim(), '插件名称', 100), description: text(value.description ?? '', '插件说明', 2000),
    prompts: prompts(value.prompts ?? {}, `plugins[${index}].prompts`), runnerRules: rules(value.runnerRules ?? [], `plugins[${index}].runnerRules`), skills: skills(value.skills ?? [], `plugins[${index}].skills`),
  }
}

export function validateConfigPackage(value) {
  object(value, '配置包', ['format', 'schemaVersion', 'id', 'version', 'name', 'description', 'settings', 'prompts', 'runnerRules', 'skills', 'plugins'])
  if (value.format !== FORMAT || value.schemaVersion !== 1 || !identifier(value.id) || !version(value.version) || typeof value.name !== 'string' || !value.name.trim()) throw new Error('配置包格式、id 或版本号无效')
  const inputSettings = object(value.settings ?? {}, 'settings', SETTINGS)
  const settings = {}
  for (const [key, item] of Object.entries(inputSettings)) {
    if (['provider', 'model'].includes(key)) settings[key] = text(item, `settings.${key}`, 4096).trim()
    else if (key === 'baseUrl') {
      const url = text(item, 'settings.baseUrl', 4096).trim()
      if (url) {
        const parsed = new URL(url)
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('配置包 baseUrl 必须是无凭据、查询串或片段的 HTTP(S) 地址')
      }
      settings[key] = url
    } else if (key === 'maxOutputTokens') {
      if (!Number.isSafeInteger(item) || item < 256) throw new Error('配置包输出 Token 上限须为至少 256 的安全整数，不设业务最大值')
      settings[key] = item
    } else if (key === 'maxTokensField') {
      if (!['auto', 'max_tokens', 'max_completion_tokens'].includes(item)) throw new Error('配置包 Token 参数无效')
      settings[key] = item
    }
  }
  if (value.plugins !== undefined && (!Array.isArray(value.plugins) || value.plugins.length > 30)) throw new Error('配置包最多支持 30 个插件')
  const plugins = (value.plugins ?? []).map(plugin)
  if (new Set(plugins.map(item => item.id)).size !== plugins.length) throw new Error('配置包含重复的插件 id')
  const result = {
    format: FORMAT, schemaVersion: 1, id: value.id, version: value.version, name: text(value.name.trim(), 'name', 100), description: text(value.description ?? '', 'description', 4000), settings,
    prompts: prompts(value.prompts ?? {}, 'prompts'), runnerRules: rules(value.runnerRules ?? [], 'runnerRules'), skills: skills(value.skills ?? [], 'skills'), plugins,
  }
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_BYTES) throw new Error('配置包不能超过 1 MiB')
  if ([result, ...plugins].reduce((size, item) => size + JSON.stringify(item.prompts).length + JSON.stringify(item.runnerRules).length, 0) > 64000) throw new Error('配置包提示词与运行规则总量不能超过 64000 字符')
  return result
}

function emptyState() { return { active: null, history: [] } }
function validReference(value) {
  return value === null || Boolean(value && identifier(value.id) && version(value.version) && Array.isArray(value.enabledPlugins) && value.enabledPlugins.length <= 30 && value.enabledPlugins.every(identifier))
}

export class ConfigPackageStore {
  constructor(home, { secrets = () => [], settings = () => ({}) } = {}) {
    this.secrets = secrets
    this.settings = settings
    this.root = privateDirectory(path.join(home, 'config-packages'))
    this.packages = privateDirectory(path.join(this.root, 'packages'))
    this.stateFile = path.join(this.root, 'state.json')
    this.reviews = new Map()
  }
  packageDirectory(id, selectedVersion) {
    if (!identifier(id) || !version(selectedVersion)) throw new Error('配置包版本标识无效')
    return checkedPath(path.join(this.packages, id, selectedVersion), { directory: true, missing: true })
  }
  readState() {
    try {
      const state = object(JSON.parse(privateRead(this.stateFile, 64 * 1024)), '配置包状态', ['active', 'history'])
      if (!validReference(state.active) || !Array.isArray(state.history) || state.history.length > 20 || !state.history.every(validReference)) throw new Error('配置包状态无效')
      return state
    } catch (error) {
      if (error.code === 'ENOENT') return emptyState()
      throw new Error('配置包状态无效，请检查本机配置目录。')
    }
  }
  writeState(state) { atomicPrivateWrite(this.stateFile, JSON.stringify(state)) }
  assertNoSecrets(pkg) {
    const secrets = this.secrets().filter(Boolean)
    function contains(value) {
      if (typeof value === 'string') return secrets.some(secret => value.includes(secret))
      if (value && typeof value === 'object') return Object.values(value).some(contains)
      return false
    }
    if (contains(pkg)) throw new Error('配置包包含本机凭据，请移除后再导入或导出')
  }
  readInstalled(id, selectedVersion) {
    const record = object(JSON.parse(privateRead(path.join(this.packageDirectory(id, selectedVersion), 'package.json'), MAX_BYTES + 512)), '本机配置包记录', ['package', 'sha256'])
    const pkg = validateConfigPackage(record.package)
    if (pkg.id !== id || pkg.version !== selectedVersion || sha256(stableJson(pkg)) !== record.sha256) throw new Error('本机配置包校验失败，请重新导入可信版本')
    this.assertNoSecrets(pkg)
    return pkg
  }
  materialize(pkg, enabledPlugins) {
    const directory = this.packageDirectory(pkg.id, pkg.version)
    const write = (items, target) => {
      if (!items.length) return []
      privateDirectory(target)
      const files = []
      for (const skill of items) {
        const file = path.join(privateDirectory(path.join(target, skill.id)), 'SKILL.md')
        if (!fs.existsSync(file) || privateRead(file, 128 * 1024) !== skill.content) atomicPrivateWrite(file, skill.content)
        files.push(file)
      }
      return files
    }
    const paths = write(pkg.skills, path.join(directory, 'skills'))
    for (const item of pkg.plugins.filter(item => enabledPlugins.includes(item.id))) paths.push(...write(item.skills, path.join(directory, 'plugins', item.id, 'skills')))
    return paths
  }
  review(pkg) {
    this.assertNoSecrets(pkg)
    const state = this.readState()
    const baseSettings = this.settings()
    const current = state.active ? this.readInstalled(state.active.id, state.active.version) : null
    const before = { ...baseSettings, ...current?.settings }, after = { ...baseSettings, ...pkg.settings }
    const changesCredentialRoute = ['provider', 'baseUrl'].some(key => (before[key] || '') !== (after[key] || ''))
    const diff = ['settings', 'prompts', 'runnerRules', 'skills', 'plugins'].filter(key => stableJson(current?.[key] ?? (['skills', 'plugins', 'runnerRules'].includes(key) ? [] : {})) !== stableJson(pkg[key]))
    const reviewId = randomUUID(), hash = sha256(stableJson(pkg))
    this.reviews.set(reviewId, { pkg: structuredClone(pkg), hash, stateHash: sha256(stableJson(state)), settingsHash: sha256(stableJson(baseSettings)), changesCredentialRoute })
    if (this.reviews.size > 10) this.reviews.delete(this.reviews.keys().next().value)
    return { reviewId, package: pkg, sha256: hash, previous: current, diff, settingsKeys: Object.keys(pkg.settings), changesCredentialRoute }
  }
  preview(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('请选择配置包 JSON 文件的绝对路径')
    return this.review(validateConfigPackage(JSON.parse(privateRead(file, MAX_BYTES).replace(/^\uFEFF/, ''))))
  }
  reviewInstalled(id, selectedVersion) { return this.review(this.readInstalled(id, selectedVersion)) }
  change(active) {
    const state = this.readState()
    if (stableJson(state.active) === stableJson(active)) return this.list()
    this.writeState({ active, history: [...state.history, state.active].slice(-20) })
    this.reviews.clear()
    return this.list()
  }
  install(reviewId, expectedHash, allowCredentialRouting = false) {
    const review = this.reviews.get(reviewId)
    if (!review || review.hash !== expectedHash) throw new Error('请先审阅配置包，再确认启用；审阅记录可能已过期')
    if (sha256(stableJson(this.readState())) !== review.stateHash || sha256(stableJson(this.settings())) !== review.settingsHash) throw new Error('当前配置已变化，请重新审阅')
    if (review.changesCredentialRoute && allowCredentialRouting !== true) throw new Error('配置包将改变 AI 凭据的发送目标，请单独确认提供商和 API 地址')
    this.assertNoSecrets(review.pkg)
    const pkg = review.pkg, directory = this.packageDirectory(pkg.id, pkg.version), target = path.join(directory, 'package.json')
    if (fs.existsSync(target)) {
      if (stableJson(this.readInstalled(pkg.id, pkg.version)) !== stableJson(pkg)) throw new Error('同一配置包版本已安装且内容不同，请提高版本号')
    } else {
      if (this.installed().length >= MAX_VERSIONS) throw new Error('本机最多保留 100 个配置包版本')
      privateDirectory(directory)
      this.materialize(pkg, pkg.plugins.map(item => item.id))
      atomicPrivateWrite(target, JSON.stringify({ package: pkg, sha256: review.hash }), true)
    }
    const result = this.change({ id: pkg.id, version: pkg.version, enabledPlugins: pkg.plugins.map(item => item.id) })
    this.reviews.delete(reviewId)
    return result
  }
  togglePlugin(id, enabled) {
    if (typeof enabled !== 'boolean' || !identifier(id)) throw new Error('插件状态参数无效')
    const state = this.readState()
    if (!state.active) throw new Error('请先启用配置包')
    const pkg = this.readInstalled(state.active.id, state.active.version)
    if (!pkg.plugins.some(item => item.id === id)) throw new Error('插件不属于当前配置包')
    const ids = new Set(state.active.enabledPlugins)
    if (enabled) ids.add(id); else ids.delete(id)
    const enabledPlugins = pkg.plugins.filter(item => ids.has(item.id)).map(item => item.id)
    this.materialize(pkg, enabledPlugins)
    return this.change({ ...state.active, enabledPlugins })
  }
  disable() {
    try {
      const state = this.readState()
      if (state.active) this.readInstalled(state.active.id, state.active.version)
    } catch {
      this.writeState(emptyState())
      this.reviews.clear()
      return this.list()
    }
    return this.change(null)
  }
  rollback() {
    const state = this.readState()
    if (!state.history.length) throw new Error('没有可回滚的配置状态')
    const active = state.history.at(-1)
    if (active) this.materialize(this.readInstalled(active.id, active.version), active.enabledPlugins)
    this.writeState({ active, history: state.history.slice(0, -1) })
    this.reviews.clear()
    return this.list()
  }
  installed() {
    checkedPath(this.packages, { directory: true })
    const result = []
    for (const entry of fs.readdirSync(this.packages, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !identifier(entry.name)) continue
      const directory = checkedPath(path.join(this.packages, entry.name), { directory: true })
      for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
        if (!item.isDirectory() || item.isSymbolicLink() || !version(item.name)) continue
        try {
          const pkg = this.readInstalled(entry.name, item.name)
          result.push({ id: pkg.id, version: pkg.version, name: pkg.name, description: pkg.description })
        } catch { /* Invalid local versions are never activated. */ }
      }
    }
    return result.sort((a, b) => a.id.localeCompare(b.id) || b.version.localeCompare(a.version, undefined, { numeric: true }))
  }
  list() {
    const installed = this.installed()
    try {
      const state = this.readState()
      let active = null
      if (state.active) {
        const pkg = this.readInstalled(state.active.id, state.active.version)
        active = { id: pkg.id, version: pkg.version, name: pkg.name, description: pkg.description, settingsKeys: Object.keys(pkg.settings), plugins: pkg.plugins.map(item => ({ id: item.id, version: item.version, name: item.name, description: item.description, enabled: state.active.enabledPlugins.includes(item.id) })) }
      }
      return { active, previous: state.history.at(-1) ?? null, canRollback: state.history.length > 0, installed }
    } catch { return { active: null, previous: null, canRollback: false, installed, error: '本机配置包不可用，已停止加载。请停用配置包后重新导入可信版本。' } }
  }
  runtime() {
    try { return this.loadRuntime() }
    catch { return { settings: {}, prompts: { system: [], generation: [], feedback: [] }, runnerRules: [], skillPaths: [], error: '本机配置包不可用，已停止加载。请停用配置包后重新导入可信版本。' } }
  }
  loadRuntime() {
    const state = this.readState()
    if (!state.active) return { settings: {}, prompts: { system: [], generation: [], feedback: [] }, runnerRules: [], skillPaths: [] }
    const pkg = this.readInstalled(state.active.id, state.active.version)
    const enabled = pkg.plugins.filter(item => state.active.enabledPlugins.includes(item.id))
    const combinedPrompts = { system: [], generation: [], feedback: [] }, runnerRules = []
    for (const item of [pkg, ...enabled]) {
      for (const key of PROMPTS) if (item.prompts[key]) combinedPrompts[key].push(item.prompts[key])
      runnerRules.push(...item.runnerRules)
    }
    return { settings: pkg.settings, prompts: combinedPrompts, runnerRules, skillPaths: this.materialize(pkg, state.active.enabledPlugins) }
  }
  exportActive(currentSettings = {}) {
    const state = this.readState()
    if (state.active) return JSON.stringify(this.readInstalled(state.active.id, state.active.version), null, 2)
    const settings = Object.fromEntries(SETTINGS.filter(key => currentSettings[key] !== undefined).map(key => [key, currentSettings[key]]))
    const pkg = validateConfigPackage({ format: FORMAT, schemaVersion: 1, id: 'local-settings', version: '1.0.0', name: '本机设置', description: 'API Key、Skill 路径和保存目录不会导出。', settings })
    this.assertNoSecrets(pkg)
    return JSON.stringify(pkg, null, 2)
  }
}
