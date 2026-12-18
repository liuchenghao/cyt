import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

test('deselecting automation evidence clears its obsolete validation error and permits link-only generation', { timeout: 30000 }, async () => {
  const browser = await openBrowser(fixture)
  const { evaluate: js, waitFor } = browser
  try {
    await js(`document.querySelector('input[aria-label="项目目录"]').value = '/project'; __click('打开')`)
    await waitFor('document.querySelectorAll(".spec input").length === 1')
    await js(`__click('生成',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".generation-skill").options.length === 2')
    await js(`{
      const root = document.querySelector('.project-generator');
      root.querySelector('.generation-source input[value=link]').click();
      root.querySelector('.generation-source input[value=tests]').click();
      root.querySelector('input[type=url]').value = 'https://www.cnfin.com/';
      __submit(root);
    }`)
    assert.match(await js('document.querySelector(".project-generator form .form-notice.bad").textContent'), /请至少选择一个自动化测试规格/)
    await js(`document.querySelector('.generation-source input[value=tests]').click()`)
    assert.deepEqual(await js('[...document.querySelectorAll(".generation-source input:checked")].map(input => input.value)'), ['link'])
    assert.equal(await js('document.querySelector(".project-generator form").textContent.includes("请至少选择一个自动化测试规格")'), false, 'the old error must not be shown after its source is deselected')
    await js(`__submit(document.querySelector('.project-generator'))`)
    await waitFor('__calls.some(c => c.command === "ai_project_generate")')
    assert.deepEqual(await js('__calls.find(c => c.command === "ai_project_generate").args.request.sources'), ['link'])
    assert.deepEqual(await js('__calls.find(c => c.command === "ai_project_generate").args.request.automationSpecs'), [])
    assert.equal(await js('document.querySelector(".project-generator form").textContent.includes("请至少选择一个自动化测试规格")'), false)
    await js(`document.querySelector('.generation-source input[value=tests]').click(); __submit(document.querySelector('.project-generator'))`)
    assert.match(await js('document.querySelector(".project-generator form .form-notice.bad").textContent'), /请至少选择一个自动化测试规格/, 'the guard must still apply when tests are actually selected')
    assert.equal(await js('__calls.filter(c => c.command === "ai_project_generate").length'), 1)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})

test('Skill description follows the selected Skill instead of staying on the default', { timeout: 20000 }, async () => {
  const multipleSkills = fixture.replace(
    "data = [{name: 'code-test-design', path: '/skills/SKILL.md', description: '生成测试'}]",
    "data = [{name: 'code-test-design', path: '/skills/SKILL.md', description: '生成测试'}, {name: 'other', path: '/other/SKILL.md', description: '另一份 Skill 的说明'}]",
  )
  assert.notEqual(multipleSkills, fixture)
  const browser = await openBrowser(multipleSkills)
  const { evaluate: js, waitFor } = browser
  try {
    await js(`__click('生成',document.querySelector('.workspace-nav'))`)
    await waitFor('document.querySelector(".generation-skill").options.length === 3')
    assert.equal(await js('document.querySelector(".generation-skill-description").textContent'), '生成测试')
    await js(`{
      const skill = document.querySelector('.generation-skill');
      skill.value = '/other/SKILL.md'; skill.dispatchEvent(new Event('change', {bubbles:true}));
    }`)
    assert.equal(await js('document.querySelector(".generation-skill-description").textContent'), '另一份 Skill 的说明')
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
