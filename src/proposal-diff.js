// One replacement region with unchanged context keeps the complete change visible
// without a quadratic diff allocation for generated specifications.
export function diffLines(original, updated, { full = false } = {}) {
  const before = original === '' ? [] : original.split('\n')
  const after = updated === '' ? [] : updated.split('\n')
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1
  if (start === before.length && start === after.length) return full ? before.map((text) => ({ kind: 'context', text })) : []
  let endBefore = before.length
  let endAfter = after.length
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1
    endAfter -= 1
  }
  return [
    ...before.slice(full ? 0 : Math.max(0, start - 3), start).map((text) => ({ kind: 'context', text })),
    ...before.slice(start, endBefore).map((text) => ({ kind: 'removed', text })),
    ...after.slice(start, endAfter).map((text) => ({ kind: 'added', text })),
    ...after.slice(endAfter, full ? after.length : endAfter + 3).map((text) => ({ kind: 'context', text })),
  ]
}
