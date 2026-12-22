import { button } from './ui.js'

export function createAiRecovery({ onRetry, onContinue }) {
  let id = '', failed = false, token = null
  const retry = button('重试生成', onRetry)
  retry.title = '按当前输入重新生成，会重新请求模型。'
  const resume = button('继续生成', () => { if (!resume.disabled) void onContinue(token) })
  function sync(locked = false, valid = true) {
    retry.hidden = resume.hidden = !failed
    retry.disabled = locked || !valid
    resume.disabled = locked || !valid || !token
    resume.title = token ? '接着原会话整理完整提案，不重新读取项目。上下文保留15分钟，最多继续3次。'
      : '没有可继续的上下文，或输入已改变；请重试生成。'
  }
  sync()
  return { retry, resume, sync,
    begin(value) { id = value; failed = false; token = null },
    fail() { failed = true },
    event(value) { if (value.id === id && value.type === 'error') token = value.canContinue ? value.resumeToken : null },
    invalidate() { id = ''; token = null },
    clear() { id = ''; failed = false; token = null },
  }
}
