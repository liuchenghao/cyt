import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { discoverSkills } from './files.mjs'

test('skill descriptions decode folded and literal YAML text instead of displaying block markers', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cypress-skills-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const [name, description] of [
    ['folded', '>-' + '\n  第一行说明\n  第二行说明'],
    ['literal', '|-' + '\n  保留第一行\n  保留第二行'],
    ['quoted', '"这是单行说明"'],
  ]) {
    const directory = path.join(root, '.agents', 'skills', name)
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n正文不是描述。\n`)
  }
  const skills = discoverSkills(root)
  const descriptions = Object.fromEntries(skills.map(skill => [skill.name, skill.description]))
  assert.equal(descriptions.folded, '第一行说明 第二行说明')
  assert.equal(descriptions.literal, '保留第一行\n保留第二行')
  assert.equal(descriptions.quoted, '这是单行说明')
  assert.ok(descriptions['code-test-design'].length > 20, 'the bundled Skill must have its real description')
  assert.equal(descriptions['code-test-design'].includes('>-'), false)
})

test('malformed Skill metadata does not prevent valid or bundled Skills from loading', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cypress-skills-invalid-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const [name, source] of [
    ['invalid', '---\nname: [\n---\n正文'],
    ['valid', '\uFEFF---\r\nname: valid\r\ndescription: >-\r\n  有效的多行描述\r\n  正常显示\r\n---\r\n正文'],
    ['typed', '---\nname: 42\ndescription: [one, two]\n---\n正文'],
  ]) {
    const directory = path.join(root, '.agents', 'skills', name)
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, 'SKILL.md'), source)
  }
  const skills = discoverSkills(root)
  assert.equal(skills.some(skill => skill.name === 'invalid'), false)
  assert.equal(skills.find(skill => skill.name === 'valid').description, '有效的多行描述 正常显示')
  assert.equal(skills.find(skill => skill.name === 'typed').description, '')
  assert.equal(skills.some(skill => skill.name === 'code-test-design'), true)
})
