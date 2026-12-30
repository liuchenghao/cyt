import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))

function installationIssues(root, lock) {
  const issues = []
  for (const [relative, entry] of Object.entries(lock.packages)) {
    if (!relative.startsWith('node_modules/') || entry.optional) continue
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, relative, 'package.json'), 'utf8'))
      if (!pkg || typeof pkg.name !== 'string' || pkg.version !== entry.version) {
        issues.push(`${relative}（版本不符或元数据无效）`)
      }
    } catch {
      issues.push(`${relative}（缺失或不可读）`)
    }
  }
  return issues
}

export function ensureBuildDependencies({
  root = projectRoot, npmCli = process.env.npm_execpath, run = spawnSync,
  log = console.log, installFlags = [],
} = {}) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'))
  const metadata = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  if (!lock.packages?.['']) throw new Error('package-lock.json 缺少根依赖信息，请同步完整锁文件后重新构建')
  const declarations = (pkg, key) => JSON.stringify(Object.entries(pkg[key] || {}).sort(([a], [b]) => a.localeCompare(b)))
  if (['dependencies', 'devDependencies', 'optionalDependencies'].some(key => declarations(metadata, key) !== declarations(lock.packages[''], key))) {
    throw new Error('package.json 与 package-lock.json 不一致，请同步匹配的依赖声明和锁文件后重新构建')
  }
  const issues = installationIssues(root, lock)
  if (!issues.length) {
    log('构建依赖与锁文件版本一致，继续打包。')
    return { installed: false }
  }
  log(`检测到 ${issues.length} 项构建依赖缺失或版本不符：\n${issues.slice(0, 12).map(s => `  - ${s}`).join('\n')}${issues.length > 12 ? '\n  …' : ''}`)
  // Use the npm that launched this build, rather than the project-local npm
  // dependency which may itself be missing. Node avoids .cmd quoting on Windows.
  if (!npmCli || !fs.existsSync(npmCli)) throw new Error('无法定位启动构建的 npm，请通过 npm run build:windows 执行，或先运行 npm ci --include=dev --include=optional')
  const localModules = path.resolve(root, 'node_modules') + path.sep
  if (path.resolve(npmCli).startsWith(localModules)) {
    throw new Error('当前 npm 位于将被重建的项目 node_modules 中，请使用 Node.js 安装目录中的 npm 运行 npm ci --include=dev --include=optional 后重试')
  }
  log('执行 npm ci --include=dev --include=optional --install-strategy=hoisted，同步完成后再启动 Tauri。')
  const result = run(process.execPath, [npmCli, 'ci', '--include=dev', '--include=optional', '--install-strategy=hoisted', ...installFlags], {
    cwd: root, stdio: 'inherit', windowsHide: true,
  })
  if (result.error || result.status !== 0) {
    throw new Error(`npm ci 安装失败（${result.error?.code || result.status || result.signal || 'UNKNOWN'}），已停止构建；请先处理上方 npm 错误。`)
  }
  const remaining = installationIssues(root, lock)
  if (remaining.length) throw new Error(`npm ci 后依赖仍不完整，已停止构建：\n${remaining.map(s => `  - ${s}`).join('\n')}`)
  log('构建依赖已恢复并通过复查，继续打包。')
  return { installed: true }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { ensureBuildDependencies() }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
