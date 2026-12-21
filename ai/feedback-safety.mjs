import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { redactReportText } from './report-format.mjs'

export const sha256 = text => createHash('sha256').update(text).digest('hex')
export function object(value, keys, label = 'args') {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).some(key => !keys.includes(key))) throw new Error(`${label} has unsupported fields`)
  return value
}
export function text(value, max, label, required = false) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0') || (required && !value.trim())) throw new Error(`Invalid ${label}`)
  return value.trim()
}
export function identifier(value, label = 'id') {
  if (typeof value !== 'string' || !/^[a-z]+-\d{8}$/.test(value)) throw new Error(`Invalid ${label}`)
  return value
}
export const credentialSecrets = settings => [...new Set([settings?.apiKey,process.env.TTT_AI_API_KEY,process.env.CYPRESS_TAURI_AI_API_KEY,process.env.OPENAI_API_KEY].filter(value=>typeof value==='string'&&value))]
export function mask(value, secret = '') {
  let text=String(value ?? '')
  for(const key of Array.isArray(secret)?secret:[secret])if(key)text=text.replaceAll(key,'<REDACTED>')
  return redactReportText(text)
    .replace(/(\b(?:secret|token|credential|client[_-]?secret)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,;]*)/gi, '$1"<REDACTED>"')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1<REDACTED>@')
}

// Reject every existing symlink component, including the supplied root/home.
export function checkedPath(input, { directory = false, missing = false } = {}) {
  const target = path.resolve(input)
  let cursor = path.parse(target).root
  for (const part of target.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    try {
      const stat = fs.lstatSync(cursor)
      if (stat.isSymbolicLink()) throw new Error('Symlink paths are forbidden')
      if (cursor !== target && !stat.isDirectory()) throw new Error('Parent path is not a directory')
      if (cursor === target && !(directory ? stat.isDirectory() : stat.isFile())) throw new Error('Path is not a regular ' + (directory ? 'directory' : 'file'))
    } catch (error) { if (error.code !== 'ENOENT' || !missing) throw error }
  }
  return target
}
export function privateDirectory(input) {
  const target = checkedPath(input, { directory: true, missing: true })
  fs.mkdirSync(target, { recursive: true, mode: 0o700 })
  checkedPath(target, { directory: true })
  fs.chmodSync(target, 0o700)
  return target
}
export function atomicPrivateWrite(target, content, exclusive = false) {
  checkedPath(path.dirname(target), { directory: true })
  checkedPath(target, { missing: true })
  if (exclusive) {
    const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)
    let completed=false
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd);completed=true }
    finally { fs.closeSync(fd);if(!completed)fs.rmSync(target,{force:true}) }
    return
  }
  const temp = `${target}.${randomUUID()}.tmp`
  try {
    atomicPrivateWrite(temp, content, true)
    checkedPath(target, { missing: true })
    fs.renameSync(temp, target)
  } finally { fs.rmSync(temp, { force: true }) }
}
export function privateRead(target, maxBytes) {
  checkedPath(target)
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Private file exceeds limit or is not regular')
    const buffer = Buffer.alloc(Math.min(stat.size + 1, maxBytes + 1))
    let bytes = 0
    while (bytes < buffer.length) {
      const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null)
      if (!count) break
      bytes += count
    }
    // Detect concurrent growth without allocating an unbounded read buffer.
    if (bytes > maxBytes || (bytes === buffer.length && fs.fstatSync(fd).size > bytes)) throw new Error('Private file exceeds limit or changed during read')
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytes))
  } finally { fs.closeSync(fd) }
}
export function abortable(promise, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || new Error('Cancelled'))
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
