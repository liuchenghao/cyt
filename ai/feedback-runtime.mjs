import path from 'node:path'
import { FeedbackStore } from './feedback-store.mjs'
import { FrontendRepair } from './frontend-repair.mjs'
import { object, identifier, credentialSecrets, checkedPath, privateRead, atomicPrivateWrite } from './feedback-safety.mjs'
import { captureSources } from './frontend-validation.mjs'
import { InstalledStyles } from './installed-styles.mjs'
import { scheduleRequestTimeout } from './request-timer.mjs'

export class FeedbackRuntime {
  constructor({ home, settings, createSession, emit = () => {}, root, isBusy = () => false, timeoutMs = 180000, sourceReadOnly = false } = {}) {
    if (!settings || typeof settings.read !== 'function' || typeof createSession !== 'function' || typeof isBusy !== 'function' || !Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error('Invalid feedback runtime dependencies')
    this.settings = settings
    this.emit = emit
    this.isBusy = isBusy
    this.timeoutMs = timeoutMs
    this.sourceReadOnly = Boolean(sourceReadOnly)
    this.createSession = createSession
    this.store = new FeedbackStore(home, { secret: () => credentialSecrets(this.settings.read()) })
    this.hostBusy = false
    this.active = new Map()
    this.closed = false
    this.timer = null
    this.defaultRoot = checkedPath(root, { directory: true })
    this.workspaceFile = path.join(this.store.directory, 'source-workspace.json')
    this.styles = new InstalledStyles(this.store.directory, this.defaultRoot)
    this.sourceWorkspace = null
    this.sourceWorkspaceError = null
    this.repair = new FrontendRepair({ root: this.defaultRoot, store: this.store, settings, createSession, isBusy: () => this.busy() })
    let storedWorkspace
    try { storedWorkspace=privateRead(this.workspaceFile, 4096) }
    catch(error) { if(error.code!=='ENOENT')this.sourceWorkspaceError='上次选择的源码项目不可用，请重新选择。' }
    if(storedWorkspace!==undefined) {
      try {
        const saved=JSON.parse(storedWorkspace)
        if (!saved || typeof saved !== 'object' || !Object.hasOwn(saved,'path') || (saved.path !== null && typeof saved.path !== 'string')) throw new Error('Invalid source workspace record')
        if(saved.path)this.setSourceWorkspace(saved.path, false)
      } catch { this.sourceWorkspaceError='上次选择的源码项目不可用，请重新选择。' }
    }
    this.store.recoverInterrupted()
  }
  setSourceWorkspace(input, persist = true) {
    if (this.busy()) throw new Error('当前测试或 AI 操作正在进行，暂不能切换源码项目')
    if (input === null) {
      if (persist) atomicPrivateWrite(this.workspaceFile, JSON.stringify({ path: null }))
      const repair = new FrontendRepair({ root: this.defaultRoot, store: this.store, settings: this.settings, createSession: this.createSession, isBusy: () => this.busy() })
      this.sourceWorkspace = null
      this.sourceWorkspaceError = null
      this.repair = repair
      return { path: null, canApply: !this.sourceReadOnly }
    }
    if (typeof input !== 'string' || !input.trim() || input.length > 4096) throw new Error('请选择有效的源码目录')
    const root = checkedPath(input, { directory: true })
    for (const relative of ['package.json', 'core/Cargo.toml', 'src-tauri/Cargo.toml', 'src-tauri/src/lib.rs', 'core/src/runner.rs', '.agents/skills/frontend-feedback-fix/SKILL.md']) checkedPath(path.join(root, relative))
    const repair = new FrontendRepair({ root, store: this.store, settings: this.settings, createSession: this.createSession, isBusy: () => this.busy() })
    captureSources(root)
    if (persist) atomicPrivateWrite(this.workspaceFile, JSON.stringify({ path: root }))
    this.repair = repair
    this.sourceWorkspace = root
    this.sourceWorkspaceError = null
    return { path: root, canApply: true }
  }
  canApply() { return !this.sourceReadOnly || Boolean(this.sourceWorkspace) }
  busy() { return this.hostBusy || this.active.size > 0 || Boolean(this.isBusy()) }
  setHostBusy(value) {
    if (typeof value !== 'boolean') throw new Error('Host busy must be boolean')
    this.hostBusy = value
  }
  recordOperation(data) { return this.store.recordOperation(data) }
  event(entry) {
    // Only allow job metadata; never model deltas, tools, sources or DOM.
    try { this.emit({ event: 'ai-feedback-event', data: { id: entry.id, repairId: entry.id, type: entry.state, state: entry.state, feedbackIds: entry.feedbackIds } }) } catch { /* Consumer errors do not change persisted job state. */ }
  }
  operation(entry, status) {
    try {this.store.recordOperation({ action: 'frontend-repair', status, jobId: entry.id, source: 'tool-frontend', summary: `Frontend repair ${status}` })}
    catch { /* A persisted repair/source outcome must not be rewritten by an audit failure. */ }
  }
  async dispatch(name, args = {}) {
    if (this.closed) throw new Error('Feedback runtime is closed')
    object(args, Object.keys(args))
    switch (name) {
      case 'ai_feedback_create': return this.store.create(args)
      case 'ai_feedback_list': {
        object(args, [])
        const value = this.store.list()
        const styleState=this.styles.get()
        const pending=new Set(value.feedback.filter(item=>item.state==='pending').map(item=>item.id))
        return {...value,repairs:value.repairs.map(item=>{
          const sourceMatchesWorkspace=item.rootHash===this.repair.rootHash
          let sourceApplyReason=!this.canApply()?'请选择源码项目，再重新生成该项目的方案；安装版的 JavaScript、Rust 修改需重新构建并安装。'
            :!sourceMatchesWorkspace?'方案来自其他源码项目，请选择原项目，或针对当前项目重新生成方案。':''
          let sourceChangedFiles=[]
          if(!sourceApplyReason && ['proposed','rolled-back'].includes(item.state)) {
            try {
              sourceChangedFiles=this.repair.changedFiles(item,'apply')
              if(sourceChangedFiles.length)sourceApplyReason=`源码已变化：${sourceChangedFiles.join('、')}。请按当前源码重新生成方案，保留现有修改。`
            } catch {sourceApplyReason='当前源码文件不可读取，请检查源码项目后重新生成方案。'}
          }
          return {...item,sourceMatchesWorkspace,localStyleApplied:styleState.repairId===item.id,sourceApplyReason,sourceChangedFiles,
            canRegenerate:this.canApply() && sourceMatchesWorkspace && ['proposed','rolled-back'].includes(item.state) && item.feedbackIds.length>0 && item.feedbackIds.every(id=>pending.has(id)),
            styleApplyReason:this.sourceReadOnly?this.styles.applyReason(item):'本机样式覆盖只适用于安装版。'}
        }),sourceReadOnly:!this.canApply(),sourceWorkspace:this.sourceWorkspace,installed:this.sourceReadOnly,installedStyleRepairId:styleState.repairId,installedStyleStale:styleState.stale,sourceWorkspaceError:this.sourceWorkspaceError}
      }
      case 'ai_feedback_source_set': object(args, ['path']); return this.setSourceWorkspace(args.path ?? null)
      case 'ai_feedback_style_get': object(args, []); return this.styles.get()
      case 'ai_feedback_style_apply': {
        object(args, ['repairId']); identifier(args.repairId, 'repairId')
        if (!this.sourceReadOnly) throw new Error('本机样式覆盖只适用于安装版。')
        if (this.busy()) throw new Error('当前测试或 AI 操作正在进行，暂不能应用样式。')
        const entry = this.store.getRepair(args.repairId)
        const result = this.styles.apply(entry)
        this.operation(entry, 'applied')
        return result
      }
      case 'ai_feedback_style_rollback': {
        object(args, ['repairId']); identifier(args.repairId, 'repairId')
        if (this.busy()) throw new Error('当前测试或 AI 操作正在进行，暂不能回滚样式。')
        const result = this.styles.rollback(args.repairId)
        this.operation({id:args.repairId}, 'rolled-back')
        return result
      }
      case 'ai_feedback_config': return this.store.config(args)
      case 'ai_feedback_run': return this.run(args)
      case 'ai_feedback_cancel': return this.cancel(args)
      case 'ai_feedback_apply': case 'ai_feedback_rollback': {
        object(args, ['repairId'])
        identifier(args.repairId, 'repairId')
        if (!this.canApply()) throw new Error('安装版不能直接修改应用源码；请选择可信源码项目后应用方案，再原生重建并安装新版。')
        const entry = name.endsWith('_apply') ? this.repair.apply(args.repairId) : this.repair.rollback(args.repairId)
        this.event(entry)
        this.operation(entry, entry.state)
        return entry
      }
      case 'ai_operation_record': return this.recordOperation(args)
      case 'ai_operation_list': return this.store.listOperations(args)
      case 'ai_feedback_history': return this.store.listHistory(args)
      default: throw new Error('Unknown feedback command')
    }
  }
  pending(ids) {
    const entries = this.store.list().feedback.filter(item => item.state === 'pending')
    if (ids === undefined) {
      const covered=new Set(this.store.list().repairs.filter(item=>item.rootHash===this.repair.rootHash && ['queued','running','proposed','applying','recovery-required'].includes(item.state)).flatMap(item=>item.feedbackIds))
      return entries.filter(item=>!covered.has(item.id)).slice(0,50)
    }
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 || new Set(ids).size !== ids.length) throw new Error('feedbackIds must contain 1-50 unique pending ids')
    ids.forEach(id => identifier(id, 'feedbackId'))
    const selected = ids.map(id => entries.find(item => item.id === id))
    if (selected.some(item => !item)) throw new Error('Feedback is missing or already resolved')
    return selected
  }
  run(args = {}, { trigger = 'manual', day = null } = {}) {
    object(args, ['feedbackIds'])
    if (this.closed) throw new Error('Feedback runtime is closed')
    if (this.busy()) return { state: 'skipped', reason: 'busy' }
    const feedback = this.pending(args.feedbackIds)
    if (!feedback.length) return { state: 'skipped', reason: 'no-pending-feedback' }
    const entry = this.store.queue(feedback.map(item => item.id), this.repair.rootHash, trigger, day)
    const job = { controller: new AbortController(), session: null, cancelled: false, promise: null }
    this.active.set(entry.id, job)
    this.event(entry)
    // Queue persistence is completed before the async job starts and before a
    // scheduler reports a run. Persisted daily claims survive service restarts.
    job.promise = Promise.resolve().then(() => this.execute(entry, feedback, job))
    return entry
  }
  async execute(entry, feedback, job) {
    const stopTimer = scheduleRequestTimeout(() => {
      const session = job.session
      job.controller.abort(new Error('Frontend repair timed out'))
      this.abortSession(session)
    }, this.timeoutMs)
    try {
      job.controller.signal.throwIfAborted()
      entry = this.store.updateRepair(entry.id, { state: 'running' })
      this.event(entry)
      this.operation(entry, 'started')
      const proposal = await this.repair.propose(feedback, job)
      job.controller.signal.throwIfAborted()
      entry = this.store.updateRepair(entry.id, { ...proposal, state: 'proposed' })
      this.event(entry)
      this.operation(entry, 'proposed')
    } catch (error) {
      const state = job.cancelled ? 'cancelled' : 'failed'
      // SDK/network diagnostics can contain full prompts and secrets. Persist
      // only an allowed failure classification, not arbitrary error payloads.
      const message = job.cancelled ? 'Frontend repair cancelled; feedback remains pending' : job.controller.signal.aborted ? 'Frontend repair timed out; feedback remains pending' : this.failureMessage(error)
      try {
        const validation = /syntax validation/.test(message) ? { syntax: 'failed', build: 'not-run', businessRegression: 'not-run', details: 'Static JavaScript syntax validation failed; no generated code executed' } : undefined
        entry = this.store.updateRepair(entry.id, { state, error: message, ...(validation ? { validation } : {}) })
        this.event(entry)
        this.operation(entry, state)
      } catch { /* Private storage failures cannot be made durable; the queued/running entry is recovered on restart. */ }
    } finally { stopTimer(); this.active.delete(entry.id) }
  }
  failureMessage(error) {
    const message = error?.message
    const allowed = [
      'Frontend JavaScript syntax validation failed', 'Frontend proposal is not valid JSON',
      'Invalid frontend proposal schema', 'Denied or duplicate frontend source path',
      'Frontend change is a no-op', 'Frontend source changed during proposal; regenerate from current edits',
      'Dynamic imports/import.meta are forbidden', 'Unsafe import path', 'New out-of-scope frontend import',
      'New/obfuscated CSS imports or URLs are forbidden', 'Unsafe code loading/evaluation',
      'Unsafe template expression', 'Escaped import paths are forbidden', 'Symlink paths are forbidden',
      'Frontend source must be nonempty and <=128 KiB', 'Frontend proposal contains configured credentials',
      'Frontend source contains configured credentials; remove them before repair',
      'Session cannot disable model tools', 'Frontend model did not finish a valid text proposal',
    ]
    return allowed.includes(message) ? message : 'Frontend proposal failed; feedback remains pending (no source changes applied)'
  }
  abortSession(session) {
    if (session && typeof session.abort === 'function') void Promise.resolve().then(() => session.abort()).catch(() => {})
  }
  cancel(args = {}) {
    object(args, ['repairId'])
    if (args.repairId !== undefined) identifier(args.repairId, 'repairId')
    const cancelled = []
    for (const [id, job] of this.active) {
      if (args.repairId !== undefined && id !== args.repairId) continue
      job.cancelled = true
      const session = job.session
      job.controller.abort(new Error('Frontend repair cancelled'))
      this.abortSession(session)
      cancelled.push(id)
      const entry = this.store.updateRepair(id, { state: 'cancelled', error: 'Frontend repair cancelled; feedback remains pending' })
      this.event(entry)
    }
    return { cancelled }
  }
  checkDue(now = new Date()) {
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error('Invalid server scheduling time')
    if (this.closed) return { state: 'skipped', reason: 'closed' }
    const schedule = this.store.state.schedule
    if (!schedule.enabled) return { state: 'skipped', reason: 'disabled' }
    if (now.getHours() < 20) return { state: 'skipped', reason: 'before-local-20:00' }
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    if (schedule.lastRunDay && day <= schedule.lastRunDay) return { state: 'skipped', reason: 'already-ran-today' }
    return this.run({}, { trigger: 'daily', day })
  }
  start() {
    if (this.closed) throw new Error('Feedback runtime is closed')
    if (this.timer) return
    this.timer = setInterval(() => { try { this.checkDue() } catch { /* Keep scheduler alive on filesystem errors; no false running event. */ } }, 30000)
    this.timer.unref?.()
    // Let the initial host busy notification arrive before the first due check.
  }
  async close() {
    if (this.closed) return
    this.closed = true
    if (this.timer) { clearInterval(this.timer); this.timer = null }
    this.cancel()
    await Promise.allSettled([...this.active.values()].map(job => job.promise))
  }
}
