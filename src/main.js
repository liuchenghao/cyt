import { el, button } from './ui.js'
import { createRunner } from './runner.js'
import { createSettings } from './settings.js'
import { createAiWorkbench } from './ai-workbench.js'
import { createProjectGenerator } from './project-generator.js'
import { createCertificatePolicy } from './certificate-switch.js'
import { hrefFromSteps } from './href-navigation.js'
import './workspace.css'

const app = document.querySelector('#app')
const shell = el('div', 'shell')
const side = el('aside', 'side')
const workspace = el('div', 'workspace')
const runRoot = el('main', 'main')
workspace.append(runRoot)
shell.append(side, workspace)
app.replaceChildren(shell)

let generator
let adjuster
let settings
let projectRoot = ''
let lastFocus
let pageSelection = ''
const drawer = el('aside', 'ai-drawer')
drawer.hidden = true
drawer.setAttribute('role', 'dialog')
drawer.setAttribute('aria-labelledby', 'ai-drawer-title')
const drawerHeader = el('header', 'drawer-heading')
const drawerTitle = el('h2', null, 'AI 调整单条用例')
drawerTitle.id = 'ai-drawer-title'
const closeDrawer = button('关闭', () => {
  drawer.hidden = true
  lastFocus?.focus()
})
drawerHeader.append(drawerTitle, closeDrawer)
drawer.append(drawerHeader)
app.append(drawer)

const certificatePolicy = createCertificatePolicy()
const runner = createRunner({
  side, root: runRoot, certificatePolicy,
  onAdjust(target, open = false) {
    if (open) { lastFocus = document.activeElement; drawer.hidden = false }
    const href = hrefFromSteps(target.steps)
    if (!adjuster.setTarget({ ...target, pageUrl: href })) return false
    const key = `${projectRoot}\n${target.spec}\n${target.test}\n${href}`
    const shouldNavigate = href && (open || pageSelection !== key)
    pageSelection = key
    if (shouldNavigate) void adjuster.navigateHref(href)
    if (!drawer.hidden) {
      adjuster.root.querySelector('[aria-label="用例说明"]')?.focus({ preventScroll: true })
      drawer.scrollTop = 0
    }
    return true
  },
  onReset() {
    if (adjuster?.isBusy()) { runner.notice('请先完成或取消当前 AI 操作，再重置运行记录。', 'bad'); return false }
    drawer.hidden = true; pageSelection = ''; lastFocus = null
    return true
  },
  onProject(info) {
    if (projectRoot !== info.root) {
      projectRoot = info.root
      drawer.hidden = true
      generator?.projectChanged()
      adjuster?.projectChanged()
    }
    generator?.loadSkills()
  },
  onState() {
    generator?.sync()
    adjuster?.sync()
  },
  onCases() { generator?.refreshCases() },
})

const generationRoot = el('section', 'workspace-view')
generationRoot.hidden = true
const generationHeader = el('header', 'view-heading')
generator = createProjectGenerator({ runner, certificatePolicy, onOpen: () => navigate('run') })
const generationHeading = el('div', 'generation-heading')
generationHeading.append(el('h1', null, '生成 / 更新测试用例'), generator.resetButton)
generationHeader.append(generationHeading,
  el('p', 'muted', '页面链接、项目代码、现有自动化规格和需求文档可自由组合。可生成批次项目、当前项目单规格或更新已运行用例。'))
generationRoot.append(generationHeader, generator.root)
adjuster = createAiWorkbench({
  mode: 'adjust', runner,
  onRerun: async (target) => { navigate('run'); return runner.rerun(target) },
  onNavigateBusy: runner.setPageBusy, onPageNavigation: runner.notice,
})
drawer.append(adjuster.root)
settings = createSettings({ onSaved() {
  generator.loadSkills(true)
  adjuster.loadSkills(true)
} })
workspace.append(generationRoot, settings.root)

const nav = el('nav', 'workspace-nav')
nav.setAttribute('aria-label', '工作区导航')
const views = { run: runRoot, generate: generationRoot, settings: settings.root }
const navButtons = new Map()
for (const [id, label] of [['run', '运行'], ['generate', '生成 / 更新'], ['settings', '设置']]) {
  const node = button(label, () => navigate(id))
  navButtons.set(id, node)
  nav.append(node)
}
side.insertBefore(nav, side.children[1])

function navigate(id) {
  if (id !== 'run') drawer.hidden = true
  for (const [key, root] of Object.entries(views)) root.hidden = id !== key
  for (const [key, node] of navButtons) {
    node.classList.toggle('active', id === key)
    if (id === key) node.setAttribute('aria-current', 'page')
    else node.removeAttribute('aria-current')
  }
  if (id === 'settings') settings.load()
  if (id === 'generate') generator.loadSkills()
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !drawer.hidden) closeDrawer.click()
})
navigate('run')
