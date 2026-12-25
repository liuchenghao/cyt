import fs from 'node:fs'
import { automationSkills, postRoundSkill, sourceSkillNames } from '../src/skill-names.js'

export { sourceSkillNames }
export const runnerApi = JSON.parse(fs.readFileSync(new URL('../.agents/skills/runner-api/references/api.json', import.meta.url), 'utf8'))
const adapters = new Set(Object.values(sourceSkillNames))

export class UnsupportedTestPoints extends Error {}

// A capability gap is a final design result, not malformed output to retry.
export function checkAutomationScope(draft) {
  if (draft?.unsupportedOnly === true && typeof draft.summary === 'string' && draft.summary.trim()) {
    throw new UnsupportedTestPoints(`待支持，未生成脚本：${draft.summary.trim().slice(0, 50000)}`)
  }
}

function requiredSkills(discovered, names) {
  return names.map(name => {
    const skill = discovered.find(item => item.name === name)
    if (!skill) throw new Error(`缺少所需 Skill：${name}`)
    return skill
  })
}

export function scriptSkills(discovered) {
  return requiredSkills(discovered, automationSkills)
}

export function roundSkills(discovered, { explore = false } = {}) {
  const names = ['test-case-design', sourceSkillNames.tests, postRoundSkill]
  return requiredSkills(discovered, [...names, ...(explore ? ['runner-api'] : automationSkills)])
}

// Discovery order preserves project/configured overrides ahead of bundled defaults.
export function composeGenerationSkills(discovered, sources, selectedPath) {
  const find = name => discovered.find(skill => skill.name === name)
  const selected = selectedPath ? discovered.find(skill => [skill.path, skill.filePath].includes(selectedPath)) : find('test-case-design')
  if (!selected) throw new Error('所选 Skill 不在已发现的项目或配置目录内')
  if (selected.name === postRoundSkill) throw new Error(`${postRoundSkill} 用于测试轮次后，不能作为生成 Skill`)
  if (automationSkills.includes(selected.name)) throw new Error(`${selected.name} 由宿主自动组合，不能作为来源 Skill`)
  const names = ['test-case-design', ...sources.map(source => sourceSkillNames[source])]
  const result = requiredSkills(discovered, names)
  // Legacy code-test-design selections are a source adapter, never permission to read code.
  if (!adapters.has(selected.name) && selected.name !== 'test-case-design') result.push(selected)
  result.push(...scriptSkills(discovered))
  return [...new Map(result.map(skill => [skill.path, skill])).values()]
}

export function skillContents(skills) {
  return skills.map(skill => ({ name: skill.name, path: skill.path, content: fs.readFileSync(skill.path, 'utf8') }))
}
