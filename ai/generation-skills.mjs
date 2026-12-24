import fs from 'node:fs'

export const sourceSkillNames = {
  link: 'page-test-design', project: 'code-test-design', tests: 'existing-test-design',
  requirements: 'document-test-design', manual: 'manual-test-design',
}
const adapters = new Set(Object.values(sourceSkillNames))

// Discovery order preserves project/configured overrides ahead of bundled defaults.
export function composeGenerationSkills(discovered, sources, selectedPath) {
  const find = name => discovered.find(skill => skill.name === name)
  const selected = selectedPath ? discovered.find(skill => [skill.path, skill.filePath].includes(selectedPath)) : find('test-case-design')
  if (!selected) throw new Error('所选 Skill 不在已发现的项目或配置目录内')
  if (selected.name === 'qa-only') throw new Error('qa-only 用于测试轮次后，不能作为生成 Skill')
  const names = ['test-case-design', ...sources.map(source => sourceSkillNames[source])]
  const result = names.map(name => {
    const skill = find(name)
    if (!skill) throw new Error(`缺少生成所需 Skill：${name}`)
    return skill
  })
  // Legacy code-test-design selections are a source adapter, never permission to read code.
  if (!adapters.has(selected.name) && selected.name !== 'test-case-design') result.push(selected)
  return [...new Map(result.map(skill => [skill.path, skill])).values()]
}

export function skillContents(skills) {
  return skills.map(skill => ({ name: skill.name, path: skill.path, content: fs.readFileSync(skill.path, 'utf8') }))
}
