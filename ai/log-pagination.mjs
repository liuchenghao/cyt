export function paginateLogs(records, { page = 1, pageSize = 20 } = {}) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 100000
    || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new Error('日志页码或每页数量无效')
  const total = records.length
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const current = Math.min(page, totalPages)
  const end = total - (current - 1) * pageSize
  return { items: records.slice(Math.max(0, end - pageSize), end).reverse(), total, page: current, pageSize, totalPages }
}
