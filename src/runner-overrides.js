export function createOverrideStore(projectRoot) {
  const values = new Map()

  function key(spec) {
    return `${projectRoot() || ''}\n${spec}`
  }

  function get(spec) {
    return values.get(key(spec)) || null
  }

  function set(spec, value) {
    if (!value || typeof value.original !== 'string' || typeof value.updated !== 'string' || !value.updated.trim()) {
      throw new Error('调整覆盖内容不完整')
    }
    if (value.updated.length > 1024 * 1024) throw new Error('调整覆盖内容超过 1 MiB')
    const id = key(spec)
    const previous = values.get(id)
    if (previous && value.original !== previous.updated) throw new Error('调整方案基于过期版本，请重新生成')
    values.set(id, { original: previous?.original ?? value.original, updated: value.updated })
  }

  function restore(spec) {
    return values.delete(key(spec))
  }

  function selected(specs) {
    return Object.fromEntries(specs.flatMap(spec => {
      const value = get(spec)
      return value ? [[spec, value.updated]] : []
    }))
  }

  return { get, set, restore, selected }
}
