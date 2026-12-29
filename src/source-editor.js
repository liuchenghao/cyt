import { el, button, notice } from './ui.js'

const locationPattern = /第\s*([1-9]\d*)\s*行(?=[:：])/g

// Numbers are rendered with CSS so copying the code preserves the original source.
export function renderSource(node, content, error = '', diff = []) {
  const lines = content.split('\n')
  const marked = new Set(Array.from(String(error).matchAll(locationPattern), match => Number(match[1])))
  node.style.setProperty('--line-digits', String(Math.max(2, String(lines.length).length)))
  const fragment = document.createDocumentFragment()
  lines.forEach((text, index) => {
    const row = el('span', 'source-line', text + (index < lines.length - 1 ? '\n' : ''))
    row.dataset.line = String(index + 1)
    if (diff[index]) row.classList.add('diff-line', diff[index].kind)
    if (marked.has(index + 1)) {
      row.classList.add('source-error')
      row.tabIndex = -1
      row.title = `第 ${index + 1} 行 · 错误位置`
    }
    fragment.append(row)
  })
  node.replaceChildren(fragment)
}

export function revealLine(node, line) {
  const target = line ? node.children[line - 1] : node.querySelector('.source-error')
  if (!target) return
  target.focus({ preventScroll: true })
  target.scrollIntoView({ block: 'center', inline: 'nearest' })
}

export function linkSourceLines(node, title, count, showLine) {
  const text = node.textContent
  const parts = []
  let offset = 0
  for (const match of text.matchAll(locationPattern)) {
    const line = Number(match[1])
    if (line > count) continue
    const jump = button(match[0], () => showLine(line), 'source-jump')
    jump.title = `定位到 ${title} 第 ${line} 行`
    jump.setAttribute('aria-label', jump.title)
    parts.push(text.slice(offset, match.index), jump)
    offset = match.index + match[0].length
  }
  if (parts.length) node.replaceChildren(...parts, text.slice(offset))
}

export function createSourceEditor({ title, content = '', error = '', onSave, onEditing = () => {}, editable = true }) {
  const root = el('details', 'source-review source-editor')
  const heading = el('summary')
  let selectedLine = null
  function selectLine(index) {
    const lines = input.value.split('\n')
    if (index >= lines.length) return
    const start = lines.slice(0, index).join('\n').length + (index ? 1 : 0)
    input.setSelectionRange(start, start + lines[index].length)
    input.scrollTop = index * parseFloat(getComputedStyle(input).lineHeight) - input.clientHeight / 2
    syncScroll()
  }
  const edit = button('编辑', event => {
    event.preventDefault(); event.stopPropagation()
    if (edit.disabled) return
    root.open = true; input.value = current; setEditing(true)
    updateNumbers()
    input.focus()
    const line = selectedLine || output.querySelector('.source-error')?.dataset.line
    if (line) selectLine(Number(line) - 1)
  })
  edit.hidden = !editable
  heading.append(el('span', null, title), edit)
  const output = el('pre', 'source-code')
  renderSource(output, content, error)
  const editor = el('div', 'source-editor-form')
  const field = el('div', 'source-input-wrap')
  const gutter = el('div', 'source-editor-gutter')
  gutter.setAttribute('aria-hidden', 'true')
  const numbers = el('pre')
  gutter.append(numbers)
  const input = el('textarea', 'source-editor-input')
  input.rows = 12
  input.wrap = 'off'
  input.spellcheck = false
  input.setAttribute('aria-label', `编辑${title}`)
  let lineCount = 0
  function syncScroll() { numbers.style.transform = `translateY(${-input.scrollTop}px)` }
  function updateNumbers() {
    const count = input.value.split('\n').length
    if (count !== lineCount) {
      lineCount = count
      numbers.textContent = Array.from({ length: count }, (_, i) => i + 1).join('\n')
      gutter.style.width = `${Math.max(2, String(count).length) + 3}ch`
    }
    syncScroll()
  }
  input.addEventListener('input', updateNumbers)
  input.addEventListener('scroll', syncScroll)
  field.append(gutter, input)
  const feedback = notice()
  const save = button('保存修改', async () => {
    if (save.disabled) return
    busy = true; sync()
    try {
      const value = await onSave(input.value)
      current = typeof value === 'string' ? value : input.value
      selectedLine = null
      renderSource(output, current)
      feedback.set(); setEditing(false)
    } catch (error) { feedback.set(error, 'bad') }
    finally { busy = false; sync() }
  }, 'primary')
  const cancel = button('取消编辑', () => { if (!busy) { feedback.set(); setEditing(false) } })
  const actions = el('div', 'actions')
  actions.append(save, cancel)
  editor.append(field, actions, feedback.node)
  root.append(heading, output, editor)
  let current = content
  let editing = false
  let busy = false
  let locked = false

  function sync(value = locked) {
    locked = value
    edit.disabled = locked || busy || editing
    input.disabled = locked || busy
    save.disabled = locked || busy
    cancel.disabled = busy
    editor.hidden = !editing
    output.hidden = editing
  }
  function setEditing(value) {
    if (editing !== value) { editing = value; onEditing(value) }
    sync()
  }
  sync()
  return {
    root, sync, isEditing: () => editing,
    get lineCount() { return output.childElementCount },
    showLine(line) {
      root.open = true; selectedLine = line
      if (editing) { input.focus(); selectLine(line - 1) }
      else revealLine(output, line)
    },
    setContent(value) { current = value; selectedLine = null; input.value = value; renderSource(output, value); feedback.set(); setEditing(false) },
  }
}
