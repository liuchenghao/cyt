import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { runtimeEnv } from './runtime-env.mjs'

function dataDirectory() {
  const current = path.join(os.homedir(), '.ttt')
  const legacy = path.join(os.homedir(), '.cypress-tauri')
  return !fs.existsSync(path.join(current, 'ai')) && fs.existsSync(path.join(legacy, 'ai')) ? legacy : current
}

export const defaultSettings = Object.freeze({
  provider: '', model: '', baseUrl: '', skillPaths: [], apiKey: '', maxOutputTokens: 16384, maxTokensField: 'auto', requestTimeoutSeconds: 300,
  projectsDirectory: path.join(dataDirectory(), 'projects'),
})

export function aiHome() {
  return path.resolve(runtimeEnv('AI_HOME') || path.join(dataDirectory(), 'ai'))
}

export class SettingsStore {
  constructor(home = aiHome()) { this.home = home }

  read() {
    try {
      return { ...defaultSettings, ...JSON.parse(fs.readFileSync(path.join(this.home, 'settings.json'), 'utf8')) }
    } catch (error) {
      if (error.code === 'ENOENT') return { ...defaultSettings, skillPaths: [] }
      throw new Error(`读取 AI 设置失败: ${error.message}`)
    }
  }

  public() {
    const { apiKey, ...settings } = this.read()
    return { ...settings, hasApiKey: Boolean(apiKey) }
  }

  save(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('settings 必须是对象')
    const next = this.read()
    for (const key of ['provider', 'model', 'baseUrl']) {
      if (!(key in patch)) continue
      if (typeof patch[key] !== 'string' || patch[key].length > 4096) throw new Error(`${key} 必须是字符串`)
      next[key] = patch[key].trim()
    }
    if ('maxOutputTokens' in patch) {
      if (!Number.isInteger(patch.maxOutputTokens) || patch.maxOutputTokens < 256 || patch.maxOutputTokens > 65536) throw new Error('输出 Token 上限须为 256–65536 的整数')
      next.maxOutputTokens = patch.maxOutputTokens
    }
    if ('requestTimeoutSeconds' in patch) {
      if (!Number.isInteger(patch.requestTimeoutSeconds) || patch.requestTimeoutSeconds < 30 || patch.requestTimeoutSeconds > 540) throw new Error('AI 请求超时须为 30–540 秒的整数')
      next.requestTimeoutSeconds = patch.requestTimeoutSeconds
    }
    if ('maxTokensField' in patch) {
      if (!['auto','max_tokens','max_completion_tokens'].includes(patch.maxTokensField)) throw new Error('输出 Token 参数兼容方式无效')
      next.maxTokensField = patch.maxTokensField
    }
    if (next.baseUrl) {
      const url = new URL(next.baseUrl)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('baseUrl 必须为无内嵌凭据的 HTTP(S) 地址')
    }
    if ('projectsDirectory' in patch) {
      if (typeof patch.projectsDirectory !== 'string' || !patch.projectsDirectory.trim() || patch.projectsDirectory.length > 4096) throw new Error('请填写生成项目保存目录')
      next.projectsDirectory = path.resolve(patch.projectsDirectory.trim())
    }
    if ('skillPaths' in patch) {
      if (!Array.isArray(patch.skillPaths) || patch.skillPaths.length > 100 || patch.skillPaths.some(p => typeof p !== 'string' || !p.trim())) {
        throw new Error('skillPaths 必须是路径字符串数组')
      }
      next.skillPaths = [...new Set(patch.skillPaths.map(p => path.resolve(p.trim())))]
    }
    if ('apiKey' in patch && typeof patch.apiKey !== 'string') throw new Error('apiKey 必须是字符串')
    // A blank password input preserves the stored key; clearing is explicit.
    if (patch.apiKey?.trim()) next.apiKey = patch.apiKey.trim()
    if (patch.clearApiKey === true) next.apiKey = ''
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 })
    const destination = path.join(this.home, 'settings.json')
    const temporary = `${destination}.${randomUUID()}.tmp`
    try {
      fs.writeFileSync(temporary, JSON.stringify(next, null, 2), { mode: 0o600, flag: 'wx' })
      fs.renameSync(temporary, destination)
    } finally {
      fs.rmSync(temporary, { force: true })
    }
    return this.public()
  }
}
