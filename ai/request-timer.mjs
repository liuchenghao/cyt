const MAX_TIMER_MS = 2147483647

// Node clamps longer delays to 1 ms. Re-arm bounded chunks instead of truncating the requested deadline.
export function scheduleRequestTimeout(callback, delayMs) {
  if (!Number.isFinite(delayMs) || delayMs < 1) throw new Error('AI 请求计时无效')
  const started = Date.now()
  let timer, cancelled = false
  function check() {
    if (cancelled) return
    const remaining = delayMs - (Date.now() - started)
    if (remaining <= 0) { callback(); return }
    timer = setTimeout(check, Math.min(remaining, MAX_TIMER_MS))
    timer.unref?.()
  }
  check()
  return () => { cancelled = true; clearTimeout(timer) }
}
