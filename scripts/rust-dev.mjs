import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = fileURLToPath(new URL('../', import.meta.url))
export function rustDevelopmentEnv(env = process.env) {
  let config
  try { config = JSON.parse(env.TAURI_CONFIG || '{}') }
  catch { throw new Error('TAURI_CONFIG 必须是有效 JSON，未执行 Rust 命令') }
  if (!config || typeof config !== 'object' || Array.isArray(config)
    || (config.bundle !== undefined && (!config.bundle || typeof config.bundle !== 'object' || Array.isArray(config.bundle)))) throw new Error('TAURI_CONFIG 必须是配置对象，未执行 Rust 命令')
  const dev = JSON.parse(fs.readFileSync(new URL('../src-tauri/tauri.dev.conf.json', import.meta.url), 'utf8'))
  return { ...env, TAURI_CONFIG: JSON.stringify({ ...config, bundle: { ...config.bundle, ...dev.bundle } }) }
}

export function runRustDevelopment(args) {
  if (!['check', 'test', 'build'].includes(args[0]) || args.some(arg => arg === '--release' || arg === '-r' || arg === '--profile' || arg.startsWith('--profile='))) {
    throw new Error('此入口仅用于默认调试配置，不接受 release/profile；正式打包请使用 build:dmg 或 build:windows')
  }
  const result = spawnSync('cargo', args, { cwd: root, env: rustDevelopmentEnv(), stdio: 'inherit', windowsHide: true })
  if (result.error) throw new Error(`无法执行 Rust 调试命令（${result.error.code || 'SPAWN_FAILED'}），请检查 cargo 工具链`)
  return result.status ?? 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = runRustDevelopment(process.argv.slice(2)) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
