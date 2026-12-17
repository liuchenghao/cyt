import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { FeedbackRuntime } from './feedback-runtime.mjs'

export const originalUI = 'export const label = "old"\n'
export const updatedUI = 'export const label = "fixed"\n'
export function fixture(t, options = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'feedback-test-')))
  const root = path.join(base, 'source')
  const home = path.join(base, 'private')
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src/ui.js'), originalUI)
  const skill = path.join(root, '.agents/skills/frontend-feedback-fix')
  fs.mkdirSync(skill, { recursive: true })
  fs.copyFileSync(new URL('../.agents/skills/frontend-feedback-fix/SKILL.md', import.meta.url), path.join(skill, 'SKILL.md'))
  const calls = []
  const sessions = []
  let output = JSON.stringify({ summary: 'Repair label. Manually verify visible text.', changes: [{ path: 'src/ui.js', updated: updatedUI }] })
  let apiKey = options.apiKey || ''
  const settings = { read: () => ({ apiKey, provider: 'fake', model: 'fake' }) }
  const createSession = async args => {
    calls.push(args)
    const session = {
      messages: [{ role: 'assistant', stopReason: 'stop' }], prompts: [], tools: null, disposed: 0, aborted: 0,
      agent: {}, setActiveToolsByName(names) { this.tools = names },
      async prompt(value) { this.prompts.push(value); if (options.prompt) await options.prompt(value, this) },
      getLastAssistantText() { return output },
      abort() { this.aborted++ }, dispose() { this.disposed++ },
    }
    sessions.push(session)
    if (options.create) return options.create(args, session)
    return session
  }
  const events = []
  const dependencies = { home, root, settings, createSession, emit: event => events.push(event), timeoutMs: options.timeoutMs ?? 1000, isBusy: options.isBusy || (() => false) }
  const runtime = new FeedbackRuntime(dependencies)
  t.after(async () => { await runtime.close(); fs.rmSync(base, { recursive: true, force: true }) })
  return { base, root, home, runtime, dependencies, settings, calls, sessions, events, output(value) { output = typeof value === 'string' ? value : JSON.stringify(value) }, secret(value) { apiKey = value } }
}
export async function waitJob(runtime, id) {
  const job = runtime.active.get(id)
  if (job) await job.promise
  return runtime.store.getRepair(id)
}
export async function proposal(context) {
  await context.runtime.dispatch('ai_feedback_create', { text: 'The label is wrong' })
  const queued = await context.runtime.dispatch('ai_feedback_run')
  return waitJob(context.runtime, queued.id)
}
