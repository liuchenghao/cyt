import { SettingsStore } from './settings.mjs'
import { discoverSkills, projectRoot, readSpec } from './files.mjs'
import { ProposalStore } from './proposals.mjs'
import { createPiSession, proposalPrompt } from './pi-session.mjs'

function abortable(promise, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason || new Error('AI 已取消'))
    signal.addEventListener('abort', aborted, { once: true })
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted))
  })
}

export class AiController {
  constructor({ home, createSession = createPiSession, emit = () => {}, timeoutMs = 180000 } = {}) {
    this.settings = new SettingsStore(home)
    this.proposals = new ProposalStore(this.settings.home)
    this.createSession = createSession
    this.emit = emit
    this.timeoutMs = timeoutMs
    this.active = new Map()
  }

  async dispatch(command, args = {}, transportId) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('args 必须是对象')
    const name = command.startsWith('ai_') ? command : `ai_${command}`
    switch (name) {
      case 'ai_settings_get': return this.settings.public()
      case 'ai_settings_save': return this.settings.save(args.settings || args)
      case 'ai_skills': return discoverSkills(args.project, this.settings.read().skillPaths)
      case 'ai_apply': return this.proposals.apply(args)
      case 'ai_cancel': return this.cancel(args.requestId ?? args.id)
      case 'ai_generate': case 'ai_adjust': return this.propose(name, args, args.id ?? transportId)
      default: throw new Error(`未知 AI 命令: ${command}`)
    }
  }

  cancel(id) {
    const cancelled = []
    for (const [key, job] of this.active) {
      if (id != null && String(id) !== key) continue
      cancelled.push(job.id)
      job.controller.abort(new Error('AI 已取消'))
      if (job.session) void Promise.resolve(job.session.abort()).catch(() => {})
    }
    return { cancelled }
  }

  async propose(command, args, id) {
    if (!['string', 'number'].includes(typeof id) || String(id).length > 200) throw new Error('AI 请求需要唯一 id')
    const key = String(id)
    if (this.active.has(key)) throw new Error('相同 id 的 AI 请求正在运行')
    if (this.active.size >= 4) throw new Error('最多同时运行 4 个 AI 请求')
    if (typeof args.instruction !== 'string' || !args.instruction.trim() || args.instruction.length > 50000) throw new Error('请填写 AI 调整或生成要求（最多 50000 字符）')
    const project = projectRoot(args.project)
    const snapshot = readSpec(project, args.spec || 'cypress/e2e/ai-generated.cy.js', command === 'ai_adjust')
    const settings = this.settings.read()
    const skills = discoverSkills(project, settings.skillPaths)
    const skill = args.skillPath ? skills.find(item => item.path === args.skillPath || item.filePath === args.skillPath)
      : args.skillPath === null ? null : skills.find(item => item.name === 'code-test-design')
    if (args.skillPath && !skill) throw new Error('所选 Skill 不在已发现的项目或配置目录内')
    if (command === 'ai_generate' && !skill) throw new Error('生成用例前请选择 Skill')
    const job = { id, controller: new AbortController(), session: null }
    const signal = job.controller.signal
    this.active.set(key, job)
    const timer = setTimeout(() => job.controller.abort(new Error('AI 请求超时')), this.timeoutMs)
    timer.unref?.()
    let unsubscribe = () => {}
    const event = data => this.emit({ event: 'ai-event', data: { ...data, id } })
    try {
      event({ type: 'started', spec: snapshot.relative, test: args.test || '' })
      const creating = Promise.resolve().then(() => this.createSession({ project, settings, skillPath: skill?.path, signal }))
      // A factory finishing after cancellation must not leak an agent session.
      void creating.then(session => { if (signal.aborted) session.dispose() }, () => {})
      job.session = await abortable(creating, signal)
      signal.throwIfAborted()
      if (job.session.model) event({ type: 'model', provider: job.session.model.provider, model: job.session.model.id })
      unsubscribe = job.session.subscribe(value => {
        if (signal.aborted) return
        if (value.type === 'message_update' && value.assistantMessageEvent?.type === 'text_delta') {
          event({ type: 'text_delta', text: value.assistantMessageEvent.delta })
        } else if (value.type === 'tool_execution_start' || value.type === 'tool_execution_end') {
          event({ type: value.type, toolName: value.toolName, path: value.args?.path, isError: value.isError || false })
        }
      })
      await abortable(job.session.prompt(proposalPrompt(command, args, snapshot, skill)), signal)
      signal.throwIfAborted()
      let final = [...(job.session.messages || [])].reverse().find(message => message.role === 'assistant')
      // A tool-only turn can end when every pending tool call hits the read guard.
      if (final?.stopReason === 'toolUse') {
        event({ type: 'finalizing', text: '已结束源码读取，正在整理最终提案…' })
        job.session.setActiveToolsByName([])
        await abortable(job.session.prompt('读取阶段已结束，禁止继续调用工具。请只依据已经读取的证据，返回约定的完整 JSON 提案 {summary,specPath,original,updated,pageScript}。提案是供用户审阅的草案，不是直接写文件；即使证据不足或存在歧义，也必须返回一份最小、完整、可审阅的 Cypress 规格，把未确认点写进 summary。生成任务的 updated 绝不能为空；不得编造未读取的应用行为，不得删除断言来掩盖不确定性。'), signal)
        signal.throwIfAborted()
        final = [...(job.session.messages || [])].reverse().find(message => message.role === 'assistant')
      }
      if (final?.stopReason === 'error' || final?.stopReason === 'aborted') throw new Error(final.errorMessage || 'AI 请求失败')
      if (final?.stopReason === 'length') throw new Error('AI 输出达到长度限制，请缩小调整范围')
      let result
      try {
        result = this.proposals.add(project, snapshot, job.session.getLastAssistantText())
      } catch (error) {
        if (!/提案摘要和规格内容不能为空|提案不是有效 JSON|提案缺少字符串字段/.test(error.message)) throw error
        event({ type: 'repairing', text: '模型首次提案不完整，正在请求可审阅版本…' })
        job.session.setActiveToolsByName?.([])
        await abortable(job.session.prompt('上一次返回不是可应用的完整提案。不要解释或拒绝生成，请只返回唯一 JSON 对象 {summary,specPath,original,updated,pageScript}；updated 必须是非空的完整 Cypress 规格，original 必须逐字等于输入快照。证据不足时生成最小保守用例，并在 summary 中记录限制。不要调用工具。'), signal)
        signal.throwIfAborted()
        final = [...(job.session.messages || [])].reverse().find(message => message.role === 'assistant')
        if (final?.stopReason === 'error' || final?.stopReason === 'aborted') throw new Error(final.errorMessage || 'AI 请求失败')
        result = this.proposals.add(project, snapshot, job.session.getLastAssistantText())
      }
      event({ type: 'completed', proposalId: result.proposalId })
      return result
    } catch (error) {
      const reason = signal.aborted ? signal.reason : error
      let message = reason?.message || String(reason)
      if (settings.apiKey) message = message.replaceAll(settings.apiKey, '[redacted]')
      event({ type: signal.aborted ? 'cancelled' : 'error', text: message })
      throw new Error(message)
    } finally {
      clearTimeout(timer)
      unsubscribe()
      job.session?.dispose()
      this.active.delete(key)
    }
  }
}
