import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { parseAst } from 'rollup/parseAst'
import { checkedPath, privateRead, sha256, object } from './feedback-safety.mjs'

export const REPAIR_FILES = Object.freeze([
  'src/main.js', 'src/project-generator.js', 'src/project-review.js', 'src/source-editor.js',
  'src/ui.js', 'src/step-list.js', 'src/proposal.js', 'src/styles.css', 'src/workspace.css',
  'src/artifacts-view.js', 'src/feedback-view.js', 'src/operation-logs.js', 'src/ai-workbench.js',
  'src/runner.js', 'src/runner-view.js', 'src/runner-overrides.js', 'src/runner-rounds.js',
  'src/run-reporting.js', 'src/proposal-diff.js', 'src/page-snapshot.js',
  'src-tauri/src/lib.rs', 'src-tauri/src/artifacts.rs', 'src-tauri/src/control.rs',
  'src-tauri/src/navigation.rs', 'src-tauri/src/probe.rs', 'src-tauri/src/reporting.rs',
  'src-tauri/src/runtime.rs', 'src-tauri/src/webview.rs', 'src-tauri/src/webview_windows.rs',
  'core/src/lib.rs', 'core/src/design.rs', 'core/src/project.rs', 'core/src/runner.rs',
  'core/src/runner/assertions.rs', 'core/src/runner/cases.rs', 'core/src/runner/commands.rs',
  'core/src/runner/support.rs', 'core/src/server.rs',
])
export const FRONTEND_FILES = REPAIR_FILES
export const FRONTEND_SKILL = '.agents/skills/frontend-feedback-fix/SKILL.md'
export const MAX_SOURCE_BYTES = 128 * 1024
const MAX_TOTAL = 1024 * 1024

export function sourcePath(root, relative) {
  if (typeof relative !== 'string' || !REPAIR_FILES.includes(relative)) throw new Error('Denied frontend source path')
  checkedPath(root, { directory: true })
  return checkedPath(path.join(root, relative))
}
export function boundedSource(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value) > MAX_SOURCE_BYTES || value.split('\n').length - (value.endsWith('\n') ? 1 : 0) > 500) throw new Error('Frontend source must be nonempty, <=128 KiB and <=500 lines')
  return value
}
export function readSource(root, relative) {
  const target = sourcePath(root, relative)
  return boundedSource(privateRead(target, MAX_SOURCE_BYTES))
}
export function captureSources(root) {
  const snapshots = []
  let total = 0
  for (const relative of FRONTEND_FILES) {
    if (!fs.existsSync(path.join(root, relative))) {
      // existsSync hides dangling symlinks; still reject them and unsafe parents.
      checkedPath(path.join(root, relative), { missing: true })
      continue
    }
    const original = readSource(root, relative)
    total += Buffer.byteLength(original)
    if (total > MAX_TOTAL) throw new Error('Frontend snapshot exceeds 1 MiB')
    snapshots.push({ path: relative, original, originalSha256: sha256(original) })
  }
  if (!snapshots.length) throw new Error('No whitelisted frontend sources found')
  return snapshots
}
export function readSkill(root) {
  return privateRead(checkedPath(path.join(root, FRONTEND_SKILL)), 64 * 1024)
}
export function parseChanges(output, snapshots) {
  if (typeof output !== 'string' || Buffer.byteLength(output) > 2 * MAX_TOTAL) throw new Error('Invalid model output size')
  let proposal
  try { proposal = JSON.parse(output) } catch { throw new Error('Frontend proposal is not valid JSON') }
  object(proposal, ['summary', 'changes'], 'Frontend proposal')
  if (typeof proposal.summary !== 'string' || !proposal.summary.trim() || proposal.summary.length > 4000 || !Array.isArray(proposal.changes) || !proposal.changes.length || proposal.changes.length > REPAIR_FILES.length) throw new Error('Invalid frontend proposal schema')
  const seen = new Set()
  let total = 0
  const files = proposal.changes.map(change => {
    object(change, ['path', 'updated'], 'Frontend change')
    const snapshot = snapshots.find(item => item.path === change.path)
    if (!snapshot || seen.has(change.path)) throw new Error('Denied or duplicate frontend source path')
    seen.add(change.path)
    const updated = boundedSource(change.updated)
    total += Buffer.byteLength(updated)
    if (total > MAX_TOTAL) throw new Error('Frontend changes exceed 1 MiB')
    if (updated === snapshot.original) throw new Error('Frontend change is a no-op')
    return { ...snapshot, updated, updatedSha256: sha256(updated) }
  })
  return { summary: proposal.summary, files }
}

// Rollup is Vite's existing static parser. Parse only; never load project
// configuration, resolve an import, or execute generated code.
function imports(source) {
  let ast
  try { ast = parseAst(source) } catch { throw new Error('Frontend JavaScript syntax validation failed') }
  const pending = [ast]
  const values = []
  let visited = 0
  while (pending.length) {
    if (++visited > 200000) throw new Error('Frontend AST exceeds validation limit')
    const node = pending.pop()
    if (node.type === 'ImportExpression' || (node.type === 'MetaProperty' && node.meta?.name === 'import')) throw new Error('Dynamic imports/import.meta are forbidden')
    if (['CallExpression', 'NewExpression'].includes(node.type) && node.callee?.type === 'Identifier' && ['require', 'eval', 'Function'].includes(node.callee.name)) throw new Error('Unsafe code loading/evaluation')
    if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type) && node.source) {
      const specifier = node.source
      if (typeof specifier.value !== 'string' || source.slice(specifier.start, specifier.end).includes('\\')) throw new Error('Escaped import paths are forbidden')
      values.push(specifier.value)
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) pending.push(...value.filter(item => item && typeof item.type === 'string'))
      else if (value && typeof value.type === 'string') pending.push(value)
    }
  }
  return values
}
export function guardImports(file, snapshots) {
  if (file.path.endsWith('.css')) {
    // No build is executed; retain only trusted original static stylesheet URLs.
    const directives = source => source.match(/@import\b[^;]*;|url\s*\([^)]*\)/gi) || []
    const original = new Set(directives(file.original))
    if (directives(file.updated).some(item => !original.has(item)) || /\\|@\s*import/i.test(file.updated.replace(/@import\b[^;]*;/gi, ''))) throw new Error('New/obfuscated CSS imports or URLs are forbidden')
    return
  }
  if (file.path.endsWith('.rs')) return
  const original = new Set(imports(file.original))
  for (const specifier of imports(file.updated)) {
    if (!/^(?:\.\/[a-zA-Z0-9_-]+\.(?:js|css)|@tauri-apps\/(?:api(?:\/[a-z-]+)?|plugin-dialog))$/.test(specifier)) throw new Error('Unsafe import path')
    const relative = specifier.startsWith('./') ? `src/${specifier.slice(2)}` : ''
    if (!original.has(specifier) && !snapshots.some(item => item.path === relative)) throw new Error('New out-of-scope frontend import')
  }
}
function syntaxCheck(target, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--check', target], { cwd: path.dirname(target), env: {}, stdio: ['ignore', 'ignore', 'pipe'], windowsHide:true, signal, timeout: 10000 })
    // Never retain generated code or diagnostics (node's syntax errors echo source).
    child.stderr.resume()
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error('Frontend JavaScript syntax validation failed')))
  })
}
export async function validateChanges(files, snapshots, signal) {
  const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'frontend-validation-')))
  try {
    for (const [index, file] of files.entries()) {
      signal.throwIfAborted()
      guardImports(file, snapshots)
      if (file.path.endsWith('.js')) {
        const target = path.join(temporary, `${index}.mjs`)
        fs.writeFileSync(target, file.updated, { flag: 'wx', mode: 0o600 })
        await syntaxCheck(target, signal)
      }
    }
    return { syntax: files.some(file => file.path.endsWith('.js')) ? 'passed' : 'not-run', build: 'not-run', businessRegression: 'not-run', details: 'JavaScript changes receive isolated node --check and static import/URL guards. Rust changes require reviewed cargo checks in the selected source workspace. CSS changes receive static import/URL guards. No build or business regression tests executed.' }
  } finally { fs.rmSync(temporary, { recursive: true, force: true }) }
}
