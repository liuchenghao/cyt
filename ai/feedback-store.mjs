import { paginateLogs } from './log-pagination.mjs'
import path from 'node:path'
import { atomicPrivateWrite, privateDirectory, privateRead, object, text, identifier, mask } from './feedback-safety.mjs'

const MAX_FEEDBACK = 500
const MAX_OPERATIONS = 1000
const MAX_REPAIRS = 30
const MAX_STATE = 32 * 1024 * 1024
const states = ['queued', 'running', 'proposed', 'failed', 'cancelled', 'applying', 'applied', 'rolling-back', 'rolled-back', 'recovery-required']
const operationStatuses = ['started', 'running', 'succeeded', 'completed', 'failed', 'cancelled', 'skipped', 'pending', 'applied', 'rolled-back', 'proposed']
const initial = () => ({ version: 1, counters: { feedback: 0, repair: 0, operation: 0 }, feedback: [], repairs: [], operations: [], schedule: { enabled: true, hour: 20, minute: 0, lastRunDay: null } })

export class FeedbackStore {
  constructor(home, { secret = () => '', now = () => new Date() } = {}) {
    if (typeof home !== 'string' || !path.isAbsolute(home)) throw new Error('Private home must be absolute')
    this.directory = privateDirectory(path.join(home, 'frontend-feedback'))
    this.operationsDirectory = this.directory
    this.file = path.join(this.directory, 'state.json')
    this.secret = secret
    this.now = now
    try { this.state = JSON.parse(privateRead(this.file, MAX_STATE)) }
    catch (error) { if (error.code !== 'ENOENT') { if(error instanceof SyntaxError)throw new Error('反馈存储读取失败或格式无效，请保留原文件并检查目录权限');throw error } this.state = initial() }
    this.validateState(this.state)
  }

  validateState(state) {
    object(state, ['version', 'counters', 'feedback', 'repairs', 'operations', 'schedule'], 'Stored feedback')
    if (state.version !== 1) throw new Error('Unsupported feedback storage version')
    object(state.counters, ['feedback', 'repair', 'operation'])
    if (Object.values(state.counters).some(n => !Number.isSafeInteger(n) || n < 0 || n > 99999999)) throw new Error('Invalid stored counters')
    for (const [key, max] of [['feedback', MAX_FEEDBACK], ['repairs', MAX_REPAIRS], ['operations', MAX_OPERATIONS]]) {
      if (!Array.isArray(state[key]) || state[key].length > max) throw new Error('Invalid stored history')
      if (new Set(state[key].map(item => item.id)).size !== state[key].length) throw new Error('Duplicate stored ids')
      for (const item of state[key]) identifier(item.id)
    }
    object(state.schedule, ['enabled', 'hour', 'minute', 'lastRunDay'])
    if (typeof state.schedule.enabled !== 'boolean' || state.schedule.hour !== 20 || state.schedule.minute !== 0 || (state.schedule.lastRunDay !== null && !/^\d{4}-\d{2}-\d{2}$/.test(state.schedule.lastRunDay))) throw new Error('Invalid stored schedule')
    for (const entry of state.feedback) {
      object(entry, ['id', 'title', 'text', 'source', 'state', 'createdAt', 'updatedAt', 'repairId'])
      text(entry.text, 8000, 'stored feedback', true)
      text(entry.title, 200, 'stored title'); text(entry.source, 300, 'stored source')
      if (!['pending', 'resolved'].includes(entry.state)) throw new Error('Invalid feedback state')
    }
    for (const entry of state.repairs) {
      object(entry, ['id', 'state', 'feedbackIds', 'rootHash', 'createdAt', 'updatedAt', 'summary', 'error', 'files', 'validation', 'backups', 'trigger'])
      if (!states.includes(entry.state) || !Array.isArray(entry.feedbackIds) || entry.feedbackIds.length > 50 || !Array.isArray(entry.files) || entry.files.length > 12) throw new Error('Invalid repair state')
      entry.feedbackIds.forEach(id => identifier(id))
      text(entry.summary, 4000, 'stored summary'); text(entry.error, 2000, 'stored error')
      if (!/^[a-f0-9]{64}$/.test(entry.rootHash)) throw new Error('Invalid stored source identity')
      for (const file of entry.files) {
        object(file, ['path', 'original', 'updated', 'originalSha256', 'updatedSha256'])
        text(file.path, 200, 'stored source path', true)
        for (const key of ['original', 'updated']) if (typeof file[key] !== 'string' || Buffer.byteLength(file[key]) > 128 * 1024) throw new Error('Invalid stored source')
        for (const key of ['originalSha256', 'updatedSha256']) if (!/^[a-f0-9]{64}$/.test(file[key])) throw new Error('Invalid stored SHA256')
      }
      object(entry.validation, ['syntax', 'build', 'businessRegression', 'details'])
      text(entry.validation.details, 2000, 'validation details')
      if (!Array.isArray(entry.backups) || entry.backups.length > 12) throw new Error('Invalid stored backups')
      for (const backup of entry.backups) {
        object(backup, ['path', 'original', 'applied'])
        text(backup.path, 200, 'backup path', true)
        for (const key of ['original', 'applied']) if (typeof backup[key] !== 'string' || !/^repair-\d{8}-\d+\.(original|applied)$/.test(backup[key])) throw new Error('Invalid backup name')
      }
    }
    for (const entry of state.operations) {
      object(entry, ['id', 'createdAt', 'action', 'status', 'jobId', 'spec', 'test', 'source', 'instructionSummary', 'summary'])
      this.operationInput(Object.fromEntries(Object.entries(entry).filter(([key]) => !['id', 'createdAt'].includes(key))))
    }
  }

  clean(value, max) { return mask(value, this.secret()).slice(0, max) }
  timestamp() { return this.now().toISOString() }
  next(state, kind) {
    if (state.counters[kind] >= 99999999) throw new Error('History ID limit reached')
    return `${kind}-${String(++state.counters[kind]).padStart(8, '0')}`
  }
  transaction(change) {
    const state = structuredClone(this.state)
    const result = change(state)
    // Re-mask all persisted metadata on every write using the current setting.
    for (const entry of [...state.feedback, ...state.repairs, ...state.operations]) {
      for (const key of ['text', 'title', 'source', 'summary', 'error', 'jobId', 'spec', 'test', 'instructionSummary']) if (typeof entry[key] === 'string') entry[key] = this.clean(entry[key], 8000)
      if (entry.validation) entry.validation.details = this.clean(entry.validation.details, 2000)
    }
    this.validateState(state)
    const json = JSON.stringify(state)
    if (Buffer.byteLength(json) > MAX_STATE) throw new Error('Feedback storage is full')
    atomicPrivateWrite(this.file, json)
    this.state = state
    return structuredClone(result)
  }
  list() {
    const data = structuredClone(this.state)
    // The configured exact secret may change after entries were recorded.
    for (const entry of [...data.feedback, ...data.repairs, ...data.operations]) {
      for (const key of ['text', 'title', 'source', 'summary', 'error', 'action', 'jobId', 'spec', 'test', 'instructionSummary']) if (typeof entry[key] === 'string') entry[key] = this.clean(entry[key], 8000)
      if (entry.validation) entry.validation.details = this.clean(entry.validation.details, 2000)
    }
    return { feedback: data.feedback, repairs: data.repairs, schedule: data.schedule, operationsDirectory: this.operationsDirectory }
  }
  create(args) {
    object(args, ['text', 'title', 'source'])
    const entry = { title: this.clean(text(args.title ?? '', 200, 'title'), 200), text: this.clean(text(args.text, 8000, 'feedback', true), 8000), source: this.clean(text(args.source ?? '', 300, 'source'), 300) }
    return this.transaction(state => {
      if (state.feedback.length >= MAX_FEEDBACK) {
        const index = state.feedback.findIndex(item => item.state === 'resolved')
        if (index < 0) throw new Error('Pending feedback limit reached')
        state.feedback.splice(index, 1)
      }
      const timestamp = this.timestamp()
      const result = { id: this.next(state, 'feedback'), ...entry, state: 'pending', createdAt: timestamp, updatedAt: timestamp, repairId: null }
      state.feedback.push(result)
      return result
    })
  }
  operationInput(data) {
    object(data, ['action', 'type', 'status', 'jobId', 'spec', 'test', 'source', 'instructionSummary', 'summary'], 'Operation')
    const action = text(data.action ?? data.type, 100, 'operation action', true)
    if (!/^[a-zA-Z0-9_.:-]+$/.test(action)) throw new Error('Operation action must be metadata')
    if (!operationStatuses.includes(data.status)) throw new Error('Invalid operation status')
    const result = { action: this.clean(action, 100) === action ? action : 'redacted', status: data.status }
    for (const [key, max] of [['jobId', 200], ['spec', 300], ['test', 300], ['source', 300], ['instructionSummary', 1000], ['summary', 1000]]) {
      const value = text(data[key] ?? '', max, key)
      if (/[<>]|(?:\b(?:describe|it)\s*\(|\bcy\.[a-z]+\s*\(|=>)/i.test(value.replaceAll('<REDACTED>', 'redacted'))) throw new Error('Operation logs accept metadata summaries, not specs/DOM/code')
      result[key] = this.clean(value, max)
    }
    return result
  }
  recordOperation(data) {
    const input = this.operationInput(data)
    return this.transaction(state => {
      const entry = { id: this.next(state, 'operation'), createdAt: this.timestamp(), ...input }
      state.operations.push(entry)
      state.operations = state.operations.slice(-MAX_OPERATIONS)
      return entry
    })
  }
  listOperations(args = {}) {
    object(args, ['limit', 'page', 'pageSize'])
    const clean = entry => Object.fromEntries(Object.entries(entry).map(([key, value]) => [key, typeof value === 'string' ? this.clean(value, 1000) : value]))
    if ('page' in args || 'pageSize' in args) {
      if ('limit' in args) throw new Error('分页不能同时提供 limit')
      const { items, ...pagination } = paginateLogs(this.state.operations, args)
      return { operations: items.map(clean), ...pagination, operationsDirectory: this.operationsDirectory }
    }
    const limit = args.limit ?? 100
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_OPERATIONS) throw new Error('Invalid operation limit')
    return { operations: this.state.operations.slice(-limit).map(clean), operationsDirectory: this.operationsDirectory }
  }
  listHistory(args = {}) {
    object(args, ['kind', 'page', 'pageSize'])
    if (!['feedback', 'updates'].includes(args.kind)) throw new Error('日志类型无效')
    const records = args.kind === 'feedback' ? this.state.feedback : [...this.state.repairs].sort((a,b)=>Date.parse(a.updatedAt)-Date.parse(b.updatedAt))
    const { items, ...pagination } = paginateLogs(records, args)
    const entries = items.map(entry => {
      const keys = args.kind === 'feedback'
        ? ['id', 'title', 'text', 'source', 'state', 'createdAt', 'updatedAt', 'repairId']
        : ['id', 'state', 'createdAt', 'updatedAt', 'summary', 'error', 'trigger']
      const item = Object.fromEntries(keys.map(key => [key, typeof entry[key] === 'string' ? mask(entry[key], this.secret()) : entry[key]]))
      if (args.kind === 'updates') {
        item.feedbackIds = [...entry.feedbackIds]
        item.files = entry.files.map(file => this.clean(file.path, 200))
        item.validation = { syntax: entry.validation.syntax, build: entry.validation.build, businessRegression: entry.validation.businessRegression }
      }
      return item
    })
    return { entries, ...pagination, operationsDirectory: this.operationsDirectory }
  }
  config(args) {
    object(args, ['enabled'])
    if (typeof args.enabled !== 'boolean') throw new Error('enabled must be boolean')
    return this.transaction(state => { state.schedule.enabled = args.enabled; return state.schedule })
  }
  queue(feedbackIds, rootHash, trigger, day = null) {
    return this.transaction(state => {
      if (state.repairs.length >= MAX_REPAIRS) {
        const index = state.repairs.findIndex(item => ['failed', 'cancelled', 'rolled-back'].includes(item.state) || (item.state === 'proposed' && !item.backups.length))
        if (index < 0) throw new Error('Repair history is full; retain applied backups and review existing proposals')
        state.repairs.splice(index, 1)
      }
      const timestamp = this.timestamp()
      const result = { id: this.next(state, 'repair'), state: 'queued', feedbackIds, rootHash, createdAt: timestamp, updatedAt: timestamp, summary: '', error: '', files: [], validation: { syntax: 'not-run', build: 'not-run', businessRegression: 'not-run', details: '' }, backups: [], trigger }
      state.repairs.push(result)
      if (day) state.schedule.lastRunDay = day
      return result
    })
  }
  getRepair(id) {
    identifier(id, 'repairId')
    const entry = this.state.repairs.find(item => item.id === id)
    if (!entry) throw new Error('Repair not found')
    return structuredClone(entry)
  }
  updateRepair(id, patch) {
    object(patch, ['state', 'summary', 'error', 'files', 'validation', 'backups'])
    return this.transaction(state => {
      const entry = state.repairs.find(item => item.id === id)
      if (!entry) throw new Error('Repair not found')
      Object.assign(entry, patch, { updatedAt: this.timestamp() })
      if (patch.summary !== undefined) entry.summary = this.clean(patch.summary, 4000)
      if (patch.error !== undefined) entry.error = this.clean(patch.error, 2000)
      if (patch.validation) entry.validation.details = this.clean(patch.validation.details, 2000)
      if (patch.state === 'applied' || patch.state === 'rolled-back') {
        for (const feedback of state.feedback.filter(item => entry.feedbackIds.includes(item.id) && (patch.state==='applied' || item.repairId===id))) Object.assign(feedback, { state: patch.state === 'applied' ? 'resolved' : 'pending', repairId: patch.state === 'applied' ? id : null, updatedAt: this.timestamp() })
      }
      return entry
    })
  }
  recoverInterrupted() {
    for (const entry of this.state.repairs) {
      if (['queued', 'running'].includes(entry.state)) this.updateRepair(entry.id, { state: 'failed', error: 'Repair interrupted by service restart; feedback remains pending' })
      if (['applying', 'rolling-back'].includes(entry.state)) this.updateRepair(entry.id, { state: 'recovery-required', error: 'Manual source operation interrupted; exclusive backups retained. Inspect source hashes before recovery.' })
    }
  }
}
