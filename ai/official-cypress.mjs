import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { tttSummary } from './ttt-report.mjs'
import { cypressStatus, findCypress, nodeEnvironment } from './cypress-runtime.mjs'
import { redactReportText } from './report-format.mjs'

// Preserve startup diagnostics when Cypress exits before producing its JSON result.
let diagnostics=''
for (const stream of [process.stdout,process.stderr]) {
  const write=stream.write.bind(stream)
  stream.write=(chunk,...args)=>{diagnostics=(diagnostics+String(chunk)).slice(-8000);return write(chunk,...args)}
}
function interruption(message) {
  const original=String(message || '官方 Cypress 未返回可用的规格执行结果。')
  const detail=diagnostics.replace(/\x1b\[[0-9;]*m/g,'').trim()
  return redactReportText(original+(/Could not find Cypress test run results|未返回可用/.test(original)&&detail?`\nCypress 启动信息：\n${detail}`:'')).slice(0,16000)
}

// Separate from the AI service and Rust + Node task host. Only official runs load Cypress specs as JS.
function installedCypress(project) {
  const require = createRequire(path.join(project, 'package.json'))
  const status=cypressStatus(project)
  if(!status.ready) throw new Error(status.message)
  const {folder} = findCypress(project)
  // Cypress's own child loads cypress.config.*. Make the same package available
  // there when the project uses require('cypress') and only a global install exists.
  process.env.NODE_PATH = [path.dirname(folder), process.env.NODE_PATH].filter(Boolean).join(path.delimiter)
  Object.assign(process.env,nodeEnvironment())
  delete process.env.ELECTRON_RUN_AS_NODE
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
    return { interruption: interruption(result?.message) }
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
catch (error) { reply = { interruption: interruption(error?.message || error) } }
writeFileSync(process.argv[2], JSON.stringify(reply), {flag:'wx', mode:0o600})
