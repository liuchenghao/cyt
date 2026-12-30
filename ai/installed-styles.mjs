import path from 'node:path'
import { atomicPrivateWrite, privateRead, sha256 } from './feedback-safety.mjs'
import { readSource } from './frontend-validation.mjs'

const paths = ['src/styles.css', 'src/workspace.css']
const safeCss = value => typeof value === 'string' && value.trim() && Buffer.byteLength(value) <= 128 * 1024
  && !value.includes('\0')
  && !/@import\b|url\s*\(|\\|expression\s*\(|-moz-binding|behavior\s*:/i.test(value)

export class InstalledStyles {
  constructor(directory, bundledRoot) {
    this.file = path.join(directory, 'installed-styles.json')
    this.bundledRoot = bundledRoot
  }
  readFile(file) {
    try { return JSON.parse(privateRead(file, 512 * 1024)) }
    catch (error) { if (error.code === 'ENOENT') return { repairId: null, files: {}, base: {} }; throw error }
  }
  validate(state) {
    if (!state || typeof state !== 'object' || Array.isArray(state) || !('repairId' in state) || !state.files || typeof state.files !== 'object' || Array.isArray(state.files)
      || !state.base || typeof state.base !== 'object' || Array.isArray(state.base)
      || (state.repairId !== null && !/^repair-\d{8}$/.test(state.repairId)) || Object.keys(state.files).some(file => !paths.includes(file) || !safeCss(state.files[file]))
      || Object.keys(state.base).some(file => !paths.includes(file) || !/^[a-f0-9]{64}$/.test(state.base[file]))
      || Object.keys(state.files).sort().join() !== Object.keys(state.base).sort().join()) {
      throw new Error('本机样式覆盖记录无效，请保留反馈数据并检查本地权限。')
    }
    return state
  }
  get() {
    const state = this.validate(this.readFile(this.file))
    const stale=Object.entries(state.base).some(([file,hash])=>{
      try {return sha256(readSource(this.bundledRoot,file))!==hash} catch {return true}
    })
    return { repairId: state.repairId, files: Object.keys(state.files), css: stale?'':paths.filter(file => state.files[file]).map(file => state.files[file]).join('\n'), stale }
  }
  applyReason(entry) {
    if (!entry || !['proposed', 'rolled-back'].includes(entry.state) || !/^repair-\d{8}$/.test(entry.id) || !Array.isArray(entry.files)) return '只能应用待审阅或已回滚的样式方案。'
    const files = entry.files.filter(file => paths.includes(file.path))
    if (!files.length) return '该方案不包含可直接应用的界面样式。'
    for (const file of files) {
      if (!safeCss(file.updated)) return '方案 CSS 包含不支持的资源或超出大小限制，请在源码项目审阅并应用。'
      if (typeof file.original !== 'string' || sha256(file.original) !== file.originalSha256 || sha256(file.updated) !== file.updatedSha256) return '方案 CSS 校验和不一致，请重新生成方案。'
      try {
        if (sha256(readSource(this.bundledRoot, file.path)) !== file.originalSha256) return '方案 CSS 与当前安装版本不一致，请针对当前版本重新生成，或在对应源码项目应用后重新打包。'
      } catch { return '当前安装版本的 CSS 不可读取，请重新安装完整应用。' }
    }
    return ''
  }
  apply(entry) {
    const reason = this.applyReason(entry)
    if (reason) throw new Error(reason)
    const files = entry.files.filter(file => paths.includes(file.path))
    const nextFiles = {},base={}
    for (const file of files) {
      nextFiles[file.path] = file.updated;base[file.path]=file.originalSha256
    }
    const backup = path.join(path.dirname(this.file), `installed-styles-${entry.id}.json`)
    const previous = this.validate(this.readFile(this.file))
    try {
      const saved = this.validate(JSON.parse(privateRead(backup, 512 * 1024)))
      if (JSON.stringify(saved) !== JSON.stringify(previous)) throw new Error('样式状态已变化，拒绝覆盖原有回滚记录。')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      atomicPrivateWrite(backup, JSON.stringify(previous), true)
    }
    atomicPrivateWrite(this.file, JSON.stringify({ repairId: entry.id, files: nextFiles, base }))
    return this.get()
  }
  rollback(id) {
    if (!/^repair-\d{8}$/.test(id)) throw new Error('样式修复编号无效。')
    const current = this.get()
    if (current.repairId !== id) throw new Error('只能回滚当前生效的本机样式；样式记录可能已更新。')
    const backup = path.join(path.dirname(this.file), `installed-styles-${id}.json`)
    const previous = this.validate(JSON.parse(privateRead(backup, 512 * 1024)))
    atomicPrivateWrite(this.file, JSON.stringify(previous))
    return this.get()
  }
}
