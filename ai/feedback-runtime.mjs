import { FeedbackStore } from './feedback-store.mjs'
import { FrontendRepair } from './frontend-repair.mjs'
import { object, identifier, credentialSecrets } from './feedback-safety.mjs'

export class FeedbackRuntime {
  constructor({ home, settings, createSession, emit = () => {}, root, isBusy = () => false, timeoutMs = 180000, sourceReadOnly = false } = {}) {
    if (!settings || typeof settings.read !== 'function' || typeof createSession !== 'function' || typeof isBusy !== 'function' || !Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error('Invalid feedback runtime dependencies')
    this.settings = settings
    this.emit = emit
    this.isBusy = isBusy
    this.timeoutMs = timeoutMs
    this.sourceReadOnly = Boolean(sourceReadOnly)
    this.hostBusy = false
    this.active = new Map()
    this.closed = false
    this.timer = null
    this.store = new FeedbackStore(home, { secret: () => credentialSecrets(this.settings.read()) })
    this.repair = new FrontendRepair({ root, store: this.store, settings, createSession, isBusy: () => this.busy() })
    this.store.recoverInterrupted()
  }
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
      case 'ai_feedback_list': object(args, []); return {...this.store.list(),sourceReadOnly:this.sourceReadOnly}
      case 'ai_feedback_config': return this.store.config(args)
      case 'ai_feedback_run': return this.run(args)
      case 'ai_feedback_cancel': return this.cancel(args)
      case 'ai_feedback_apply': case 'ai_feedback_rollback': {
        object(args, ['repairId'])
        identifier(args.repairId, 'repairId')
        if (this.sourceReadOnly) throw new Error('安装版不能直接修改应用源码；请在开发项目中审阅应用后重新打包。')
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
    const timer = setTimeout(() => {
      const session = job.session
      job.controller.abort(new Error('Frontend repair timed out'))
      this.abortSession(session)
    }, this.timeoutMs)
    timer.unref?.()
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
    } finally { clearTimeout(timer); this.active.delete(entry.id) }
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
      'Frontend source must be nonempty, <=128 KiB and <=500 lines', 'Frontend proposal contains configured credentials',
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
