import { el, button } from './ui.js'
import { createRunner } from './runner.js'
import { createSettings } from './settings.js'
import { createAiWorkbench } from './ai-workbench.js'
import { createProjectGenerator } from './project-generator.js'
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
let legacyGenerator
let adjuster
let settings
let projectRoot = ''
let lastFocus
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

const runner = createRunner({
  side, root: runRoot,
  onAdjust(target) {
    if (!adjuster.setTarget(target)) { drawer.hidden = false; return false }
    lastFocus = document.activeElement
    drawer.hidden = false
    adjuster.root.querySelector('[aria-label="用例说明"]')?.focus({ preventScroll: true })
    drawer.scrollTop = 0
    return true
  },
  onProject(info) {
    if (projectRoot !== info.root) {
      projectRoot = info.root
      generator?.projectChanged()
      legacyGenerator?.projectChanged()
      adjuster?.projectChanged()
    }
    projectLabel.textContent = info.root
    generator?.loadSkills()
    legacyGenerator?.loadSkills()
  },
  onState() {
    generator?.sync()
    legacyGenerator?.sync()
    adjuster?.sync()
  },
})

const generationRoot = el('section', 'workspace-view')
generationRoot.hidden = true
const generationHeader = el('header', 'view-heading')
generationHeader.append(el('h1', null, '生成测试项目'),
  el('p', 'muted', '通过页面链接或结合本地项目代码生成用例；每批用例审阅后保存为独立项目。'))
const projectLabel = el('p', 'project-label', '链接模式无需先打开项目；结合代码时请在左侧打开本地项目。')
generator = createProjectGenerator({ runner, onOpen: () => navigate('run') })
legacyGenerator = createAiWorkbench({ mode: 'generate', runner })
const legacy = el('details', 'legacy-generator')
legacy.append(el('summary', null, '在当前项目内生成单个规格'), legacyGenerator.root)
generationRoot.append(generationHeader, projectLabel, generator.root, legacy)
adjuster = createAiWorkbench({
  mode: 'adjust', runner,
  onRerun: async (target) => { navigate('run'); return runner.rerun(target) },
})
drawer.append(adjuster.root)
settings = createSettings({ onSaved() {
  generator.loadSkills(true)
  legacyGenerator.loadSkills(true)
  adjuster.loadSkills(true)
} })
workspace.append(generationRoot, settings.root)

const nav = el('nav', 'workspace-nav')
nav.setAttribute('aria-label', '工作区导航')
const views = { run: runRoot, generate: generationRoot, settings: settings.root }
const navButtons = new Map()
for (const [id, label] of [['run', '运行'], ['generate', 'Skill 生成'], ['settings', '设置']]) {
  const node = button(label, () => navigate(id))
  navButtons.set(id, node)
  nav.append(node)
}
side.insertBefore(nav, side.children[1])

function navigate(id) {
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
