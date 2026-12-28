// Only the desktop Rust + Node runner launches this host. Keep plugin stdio
// separate from the JSON lines exchanged with Rust, even for process.stdout.write.
import { fork } from 'node:child_process'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

async function register({ configFile, baseUrl, headless }) {
  const projectRoot = process.cwd()
  const file = path.join(projectRoot, configFile)
  const config = (await import(pathToFileURL(file).href)).default
  const setup = config?.e2e?.setupNodeEvents
  if (typeof setup !== 'function') throw new Error('missing setupNodeEvents')
  const resolved = { taskTimeout: 60000, ...config, ...config.e2e, projectRoot, configFile: file,
    baseUrl: baseUrl || config.e2e.baseUrl || config.baseUrl, testingType: 'e2e', isTextTerminal: headless }
  const tasks = new Map()
  function on(event, handlers) {
    if (event !== 'task') throw new Error('only task registrations are supported')
    if (!handlers || typeof handlers !== 'object') throw new Error('invalid tasks')
    for (const [name, handler] of Object.entries(handlers)) {
      if (typeof handler !== 'function') throw new Error('invalid handler')
      tasks.set(name, handler)
    }
  }
  const updated = await setup(on, resolved)
  const timeout = updated?.taskTimeout ?? resolved.taskTimeout
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 0xffffffff) throw new Error('invalid taskTimeout')
  return { tasks, timeout }
}

async function execute(tasks, { name, arg }) {
  const task = tasks.get(name)
  if (!task) return { error: 'missing' }
  let value
  try { value = await task(arg) } catch { return { error: 'threw' } }
  if (value === undefined) return { error: 'undefined' }
  try {
    const encoded = JSON.stringify(value, (_, v) => {
      if (['function','symbol','undefined'].includes(typeof v) || (typeof v === 'number' && !Number.isFinite(v))) {
        throw new Error('not JSON')
      }
      return v
    })
    if (Buffer.byteLength(encoded) > 1024 * 1024) return { error: 'size' }
    return { value: JSON.parse(encoded) }
  } catch { return { error: 'json' } }
}

if (process.argv[2] === '--plugin') {
  let registered
  process.on('disconnect', () => process.exit(0))
  process.on('message', async message => {
    if (!registered) {
      try {
        registered = await register(message)
        process.send({ timeout: registered.timeout })
      } catch { process.send({ error: 'setup' }) }
    } else {
      process.send(await execute(registered.tasks, message))
    }
  })
} else {
  const plugin = fork(new URL(import.meta.url), ['--plugin'], {
    cwd: process.argv[2], stdio: ['ignore', 2, 2, 'ipc'],
  })
  plugin.on('exit', () => process.exit(1))
  plugin.on('error', () => process.exit(1))
  plugin.on('message', message => process.stdout.write(`${JSON.stringify(message)}\n`))
  const input = createInterface({ input: process.stdin })
  input.on('line', line => plugin.send(JSON.parse(line)))
  input.on('close', () => plugin.kill())
}
