import { el, button, notice } from './ui.js'

export function createSourceEditor({ title, content = '', onSave, onEditing = () => {}, editable = true }) {
  const root = el('details', 'source-review source-editor')
  const heading = el('summary')
  const edit = button('编辑', event => {
    event.preventDefault(); event.stopPropagation()
    if (edit.disabled) return
    root.open = true; input.value = current; setEditing(true)
    input.focus()
  })
  edit.hidden = !editable
  heading.append(el('span', null, title), edit)
  const output = el('pre', 'source-code', content)
  const editor = el('div', 'source-editor-form')
  const input = el('textarea', 'source-editor-input')
  input.rows = 12
  input.spellcheck = false
  input.setAttribute('aria-label', `编辑${title}`)
  const feedback = notice()
  const save = button('保存修改', async () => {
    if (save.disabled) return
    busy = true; sync()
    try {
      const value = await onSave(input.value)
      current = typeof value === 'string' ? value : input.value
      output.textContent = current
      feedback.set(); setEditing(false)
    } catch (error) { feedback.set(error, 'bad') }
    finally { busy = false; sync() }
  }, 'primary')
  const cancel = button('取消编辑', () => { if (!busy) { feedback.set(); setEditing(false) } })
  const actions = el('div', 'actions')
  actions.append(save, cancel)
  editor.append(input, actions, feedback.node)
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
    setContent(value) { current = value; input.value = value; output.textContent = value; feedback.set(); setEditing(false) },
  }
}
