import { createInterface } from 'node:readline'
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { AiController } from './controller.mjs'
import { runtimeEnv } from './runtime-env.mjs'
import { REQUIREMENTS_PROTOCOL_MIB } from './requirements-limits.mjs'

export async function runProtocol({ input = process.stdin, output = process.stdout, createSession, home } = {}) {
  const send = message => output.write(`${JSON.stringify(message)}\n`)
  const controller = new AiController({ createSession, home, emit: send, scheduleFeedback: !createSession, sourceReadOnly: runtimeEnv('PACKAGED') === '1' })
  if (!createSession) { try {controller.getFeedback().start()} catch {console.error('反馈/日志服务启动失败，原有 AI 功能保持可用；请在反馈页重试。')} }
  const pending = new Map()
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false })
  const shutdown = () => { controller.cancel(); controller.feedback?.cancel(); lines.close() }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  try {
    for await (const line of lines) {
      if (!line.trim()) continue
      let request
      try {
        request = JSON.parse(line)
        // Report evidence has a separate 24 MiB budget; keep room for the envelope/summary.
        const limitMiB = request?.command === 'ai_requirements_parse' ? REQUIREMENTS_PROTOCOL_MIB
          : ['ai_run_report','run_report'].includes(request?.command) ? 32 : 4
        if (Buffer.byteLength(line) > limitMiB * 1024 * 1024) throw new Error(`AI 协议请求超过 ${limitMiB} MiB`)
        if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('请求必须是 JSON 对象')
        if (!['string', 'number'].includes(typeof request.id) || String(request.id).length > 200) throw new Error('请求必须有 id')
        if (typeof request.command !== 'string') throw new Error('请求必须有 command')
        if (pending.has(String(request.id))) throw new Error('transport id 已在使用')
      } catch (error) {
        send({ id: request?.id ?? null, ok: false, data: null, error: error.message })
        continue
      }
      // Never block input on an agent run: cancellation and independent requests stay responsive.
      const operation = controller.dispatch(request.command, request.args || {}, request.id)
        .then(data => send({ id: request.id, ok: true, data, error: null }))
        .catch(error => send({ id: request.id, ok: false, data: null, error: error?.message || String(error) }))
        .finally(() => pending.delete(String(request.id)))
      pending.set(String(request.id), operation)
    }
    await Promise.allSettled(pending.values())
  } finally {
    controller.cancel()
    await controller.feedback?.close()
    process.removeListener('SIGTERM', shutdown)
    process.removeListener('SIGINT', shutdown)
  }
}

// Compare canonical files, not a resolved module URL against the caller's installation alias.
const entry = process.argv[1] && existsSync(process.argv[1]) ? realpathSync.native(process.argv[1]) : null
if (entry && entry === realpathSync.native(fileURLToPath(import.meta.url))) {
  // SDK diagnostics go to stderr; stdout is exclusively JSON Lines.
  for (const method of ['log', 'info', 'debug']) console[method] = (...args) => console.error(...args)
  runProtocol().catch(error => { console.error(error.message); process.exitCode = 1 })
}
