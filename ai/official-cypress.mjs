import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { tttSummary } from './ttt-report.mjs'

// Separate from the AI service and Rust + Node task host. Only official runs load Cypress specs as JS.
function installedCypress(project) {
  const require = createRequire(path.join(project, 'package.json'))
  const explicit = process.env.TTT_CYPRESS_MODULE
  const bins = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  const roots = [path.resolve(path.dirname(process.execPath), '../lib/node_modules')]
  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, 'npm', 'node_modules'))
  for (const bin of bins) {
    roots.push(path.join(bin, 'node_modules'), path.resolve(bin, '../lib/node_modules'))
    try { roots.push(path.dirname(path.dirname(path.dirname(realpathSync(path.join(bin, 'cypress')))))) } catch {}
  }
  let manifest
  try { manifest = require.resolve(explicit ? path.resolve(project, explicit, 'package.json') : 'cypress/package.json') } catch {
    if (!explicit) {
      for (const root of roots) {
        try { manifest = require.resolve(path.join(root, 'cypress', 'package.json')); break } catch {}
      }
    }
  }
  if (!manifest) throw new Error('找不到已安装的 Cypress npm 包。请使用项目的 Cypress 依赖，或将 TTT_CYPRESS_MODULE 指向本机 Cypress 包目录。')
  const folder = path.dirname(realpathSync(manifest))
  // Cypress's own child loads cypress.config.*. Make the same package available
  // there when the project uses require('cypress') and only a global install exists.
  process.env.NODE_PATH = [path.dirname(folder), process.env.NODE_PATH].filter(Boolean).join(path.delimiter)
  return require(folder)
}

async function run(request) {
  const { specs, browser, headless, baseUrl } = request
  // Use the ordinary cwd path on Windows; Rust canonical paths can include
  // a namespace prefix that Cypress's spec glob parser does not accept.
  process.chdir(request.project)
  const project = process.cwd()
  const cypress = installedCypress(project)
  const result = await cypress.run({ project, spec: specs.join(','), browser,
    headed: !headless, record: false,
    config: { ...(baseUrl ? {baseUrl} : {}), trashAssetsBeforeRuns: false },
  })
  if (!Array.isArray(result?.runs)) {
    return { interruption: result?.message || '官方 Cypress 未返回可用的规格执行结果。' }
  }
  const executed = new Set(result.runs.map(run => run.spec?.relative?.replaceAll('\\', '/')))
  const missing = specs.filter(spec => !executed.has(spec))
  const errors = result.runs.filter(run => run.error).map(run => `${run.spec?.relative || '规格'}: ${run.error}`)
  if (missing.length) errors.push(`未执行所选规格：${missing.join('、')}`)
  const summary = tttSummary(result)
  // Cypress counts file-level compilation errors in totalFailed even when
  // no test started. Keep those errors in interruption, not the case count.
  summary.failed = summary.tests.filter(test => test.status === 'failed').length
  return {
    summary, interruption: errors.length ? errors.join('\n').slice(0, 16000) : null,
    evidence: { version: result.cypressVersion || null, browser: result.browserName || browser,
      browserVersion: result.browserVersion || null, baseUrl: result.config?.baseUrl || baseUrl || null,
      specs: result.runs.map(run => ({ spec: run.spec?.relative, stats: run.stats, error: run.error || null,
        screenshots: run.screenshots?.map(shot => shot.path) || [], video: run.video || null })) },
  }
}

let reply
try { reply = await run(JSON.parse(readFileSync(0, 'utf8'))) }
catch (error) { reply = { interruption: String(error?.message || error).slice(0, 16000) } }
writeFileSync(process.argv[2], JSON.stringify(reply), {flag:'wx', mode:0o600})
