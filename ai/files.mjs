import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseFrontmatter } from '@earendil-works/pi-coding-agent'

const bundledSkills = fileURLToPath(new URL('../.agents/skills', import.meta.url))

export function projectRoot(project) {
  if (typeof project !== 'string' || !project.trim()) throw new Error('请先选择项目')
  // Node's JS resolver can probe `C:` and fail with EISDIR for Windows extended paths.
  const root = fs.realpathSync.native(project)
  if (!fs.statSync(root).isDirectory()) throw new Error('project 必须是目录')
  return root
}

export function isWithin(root, target) {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

export function readablePath(root, input) {
  const resolved = fs.realpathSync.native(path.resolve(root, input || '.'))
  if (!isWithin(root, resolved)) throw new Error('只允许读取项目目录内的文件')
  return resolved
}

export function specFile(root, input) {
  if (typeof input !== 'string' || !input || input.includes('\0') || input.includes('\\')) throw new Error('无效的规格路径')
  const target = path.resolve(root, input)
  const relative = path.relative(root, target)
  if (!isWithin(root, target) || !/^cypress\/(?:[^/]+\/)*[^/]+\.cy\.(?:js|jsx|ts|tsx)$/.test(relative.split(path.sep).join('/'))) {
    throw new Error('仅允许修改项目 cypress 目录下的 .cy.js/.jsx/.ts/.tsx 规格')
  }
  let cursor = root
  for (const segment of relative.split(path.sep)) {
    cursor = path.join(cursor, segment)
    try {
      const stat = fs.lstatSync(cursor)
      if (stat.isSymbolicLink()) throw new Error('规格路径不允许包含符号链接')
      if (cursor !== target && !stat.isDirectory()) throw new Error('规格父路径必须是目录')
      if (cursor === target && !stat.isFile()) throw new Error('规格路径必须是普通文件')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return { target, relative: relative.split(path.sep).join('/') }
}

export function readSpec(root, input, required = false) {
  const file = specFile(root, input)
  try {
    if (fs.statSync(file.target).size > 1024 * 1024) throw new Error('规格文件超过 1 MiB')
    return { ...file, exists: true, original: fs.readFileSync(file.target, 'utf8') }
  } catch (error) {
    if (error.code !== 'ENOENT' || required) throw error
    return { ...file, exists: false, original: '' }
  }
}

export function discoverSkills(project, configured = []) {
  const root = projectRoot(project)
  const candidates = [
    path.join(root, '.agents', 'skills'), path.join(root, '.pi', 'skills'),
    path.join(root, 'skills'), path.join(root, 'SKILL.md'), ...configured, bundledSkills,
  ]
  const skills = new Map()
  const seen = new Set()
  let count = 0
  function walk(input, depth = 0) {
    if (depth > 12 || count++ > 10000) throw new Error('Skill 目录过大，请指定更精确的 skillPaths')
    let full
    try { full = fs.realpathSync.native(input) } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    if (seen.has(full)) return
    seen.add(full)
    const stat = fs.statSync(full)
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()) continue
        if (entry.isDirectory() || entry.name === 'SKILL.md') walk(path.join(full, entry.name), depth + 1)
      }
    } else if (path.basename(full) === 'SKILL.md' && stat.size <= 256 * 1024) {
      const source = fs.readFileSync(full, 'utf8')
      let frontmatter
      try { ({ frontmatter } = parseFrontmatter(source)) } catch { return }
      const field = name => typeof frontmatter?.[name] === 'string' ? frontmatter[name].trim() : ''
      skills.set(full, { name: field('name') || path.basename(path.dirname(full)), description: field('description') || '', path: full, filePath: full })
    }
  }
  for (const candidate of candidates) walk(candidate)
  return [...skills.values()]
}
