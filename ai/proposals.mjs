import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readSpec, projectRoot, specFile } from './files.mjs'
import { validateProjectLayout } from './project-layout.mjs'
import { checkAutomationScope } from './generation-skills.mjs'

export function parseProposal(text, { original } = {}) {
  if (typeof text !== 'string') throw new Error('AI 未返回提案')
  const json = text.trim().replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '')
  let proposal
  try { proposal = JSON.parse(json) } catch { throw new Error('AI 返回的提案不是有效 JSON，请重试') }
  checkAutomationScope(proposal)
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) throw new Error('提案必须是 JSON 对象')
  if (original !== undefined && !Object.hasOwn(proposal, 'original')) proposal.original = original
  for (const key of ['summary', 'specPath', 'original', 'updated', 'pageScript']) {
    if (typeof proposal[key] !== 'string') throw new Error(`提案缺少字符串字段 ${key}`)
  }
  if (!proposal.summary.trim() || !proposal.updated.trim()) throw new Error('提案摘要和规格内容不能为空')
  if (proposal.updated.length > 1024 * 1024 || proposal.pageScript.length > 100000) throw new Error('提案内容过大')
  return proposal
}

export class ProposalStore {
  constructor(home) { this.home = home; this.proposals = new Map() }

  add(project, snapshot, result, { overlay = false, sourceOverride = null, outputLayout, allowMultipleCases = false } = {}) {
    const expectedOriginal = sourceOverride ?? snapshot.original
    const proposal = parseProposal(typeof result === 'string' ? result : JSON.stringify(result), { original: expectedOriginal })
    const file = specFile(project, proposal.specPath)
    if (file.relative !== snapshot.relative) throw new Error('AI 提案修改了未选中的规格路径')
    if (proposal.original !== expectedOriginal) throw new Error('AI 提案原文与当前用例快照不一致')
    if (outputLayout) validateProjectLayout([{path:file.relative,content:proposal.updated}], outputLayout, { allowMultipleCases })
    const proposalId = randomUUID()
    const data = { proposalId, summary: proposal.summary, specPath: file.relative, original: expectedOriginal, updated: proposal.updated, pageScript: proposal.pageScript }
    this.proposals.set(proposalId, { project, exists: snapshot.exists, diskOriginal: snapshot.original, overlay, outputLayout, allowMultipleCases, data })
    while (this.proposals.size > 100) this.proposals.delete(this.proposals.keys().next().value)
    return data
  }

  apply({ project, proposalId }) {
    const stored = this.proposals.get(proposalId)
    if (!stored) throw new Error('提案不存在或已应用，请重新生成')
    if (stored.overlay) throw new Error('用例调整只作为内存覆盖运行，不会写入源文件')
    const root = projectRoot(project)
    if (root !== stored.project) throw new Error('提案不属于当前项目')
    const proposal = stored.data
    if (stored.outputLayout) validateProjectLayout([{path:proposal.specPath,content:proposal.updated}], stored.outputLayout, { allowMultipleCases: stored.allowMultipleCases })
    const snapshot = readSpec(root, proposal.specPath)
    if (snapshot.exists !== stored.exists || snapshot.original !== stored.diskOriginal) throw new Error('规格已变化，拒绝覆盖。请重新生成提案')
    let backupPath = null
    const fileChanged = !snapshot.exists || proposal.updated !== snapshot.original
    if (fileChanged) {
      const backups = path.join(this.home, 'backups')
      fs.mkdirSync(backups, { recursive: true, mode: 0o700 })
      if (snapshot.exists) {
        backupPath = path.join(backups, `${proposalId}.${randomUUID()}.original`)
        fs.writeFileSync(backupPath, snapshot.original, { mode: 0o600, flag: 'wx' })
      }
      fs.mkdirSync(path.dirname(snapshot.target), { recursive: true })
      specFile(root, proposal.specPath)
      const temporary = path.join(path.dirname(snapshot.target), `.${path.basename(snapshot.target)}.${randomUUID()}.tmp`)
      try {
        const mode = snapshot.exists ? fs.statSync(snapshot.target).mode & 0o777 : 0o644
        fs.writeFileSync(temporary, proposal.updated, { mode, flag: 'wx' })
        const current = readSpec(root, proposal.specPath)
        if (current.exists !== snapshot.exists || current.original !== snapshot.original) throw new Error('规格已变化，拒绝覆盖')
        fs.renameSync(temporary, snapshot.target)
      } finally {
        fs.rmSync(temporary, { force: true })
      }
    }
    this.proposals.delete(proposalId)
    return { proposalId, specPath: proposal.specPath, backupPath, fileChanged, pageScript: proposal.pageScript }
  }
}
