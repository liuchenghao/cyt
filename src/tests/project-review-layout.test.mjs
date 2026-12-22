import test from 'node:test'
import assert from 'node:assert/strict'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

const reviewFixture = fixture + `(() => {
  const previous = window.fetch;
  window.fetch = async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:14721/call') && JSON.parse(options.body).command === 'ai_project_prepare') {
      const {command,args} = JSON.parse(options.body); __calls.push({command,args});
      return new Response(JSON.stringify({ok:true,data:__projectProposal}), {headers:{'content-type':'application/json'}});
    }
    return previous(url, options);
  };
})();`

async function generate(browser) {
  await browser.evaluate(`__click('生成',document.querySelector('.workspace-nav'))`)
  await browser.waitFor('document.querySelector(".generation-skill").options.length === 2')
  await browser.evaluate(`document.querySelector('.generation-source input[value=link]').click(); document.querySelector('.project-generator input[type=url]').value='http://localhost:8888/'; __submit(document.querySelector('.project-generator'))`)
  await browser.waitFor('!document.querySelector(".project-proposal").hidden && document.querySelector("#project-save-directory").value === "/generated"')
}

test('project directory label and actions share a heading, input and picker stay on one line', { timeout: 30000 }, async () => {
  const browser = await openBrowser(reviewFixture, { width: 1440, height: 1000 })
  try {
    await generate(browser)
    for (const width of [1440, 960, 800, 700, 640, 540]) {
      await browser.setViewport({ width, height: 900 })
      const layout = await browser.evaluate(`(() => {
        const root=document.querySelector('.project-proposal'), section=root.querySelector('.project-destination');
        const rect=node=>{const r=node.getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,height:r.height,center:r.top+r.height/2}};
        const buttons=[...section.querySelectorAll('button')];
        return {label:rect(section.querySelector('label')),input:rect(section.querySelector('input')),
          save:rect(buttons.find(node=>node.textContent==='保存为独立项目')),prepare:rect(buttons.find(node=>node.textContent==='生成 / 刷新项目文档')),
          pick:rect(buttons.find(node=>node.textContent==='选择保存目录')),overflow:root.scrollWidth-root.clientWidth};
      })()`)
      if (width >= 800 || width === 640) {
        assert.ok(layout.label.right < layout.save.left, `${width}px: label left, actions right`)
        assert.ok(Math.abs(layout.label.center - layout.save.center) <= 1, `${width}px: label and save share one row`)
        assert.ok(Math.abs(layout.save.center - layout.prepare.center) <= 1, `${width}px: save and document buttons share one row`)
      }
      assert.ok(layout.input.top > layout.label.bottom, 'directory input sits below the heading')
      assert.ok(layout.input.right < layout.pick.left, `${width}px: input left, picker right`)
      assert.ok(Math.abs(layout.input.center - layout.pick.center) <= 1, `${width}px: directory input and picker stay on one row`)
      assert.ok(layout.overflow <= 1, `${width}px: narrow windows must not clip controls`)
      for (const key of ['input', 'save', 'prepare', 'pick']) assert.equal(layout[key].height, 21)
    }
    assert.equal(await browser.evaluate('document.querySelector("label[for=project-save-directory]").control.id'), 'project-save-directory')
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})

test('repositioned directory actions preserve edited destination through document refresh and save', { timeout: 30000 }, async () => {
  const browser = await openBrowser(reviewFixture)
  try {
    await generate(browser)
    await browser.evaluate(`document.querySelector('#project-save-directory').value='/custom-projects'; __click('选择保存目录',document.querySelector('.project-proposal'))`)
    assert.match(await browser.evaluate('document.querySelector(".project-review-content > .form-notice:last-child").textContent'), /左侧填写绝对目录路径/)
    await browser.evaluate(`__click('生成 / 刷新项目文档',document.querySelector('.project-proposal'))`)
    await browser.waitFor('__calls.some(call=>call.command === "ai_project_prepare") && ![...document.querySelectorAll(".project-proposal button")].find(node=>node.textContent === "保存为独立项目").disabled')
    assert.equal(await browser.evaluate('__calls.find(call=>call.command === "ai_project_prepare").args.request.projectId'), 'batch-1')
    assert.equal(await browser.evaluate('document.querySelector("#project-save-directory").value'), '/custom-projects')
    await browser.evaluate(`__click('保存为独立项目',document.querySelector('.project-proposal'))`)
    await browser.waitFor('document.querySelector(".project-proposal").textContent.includes("已保存：") && [...document.querySelectorAll(".project-proposal button")].some(node=>node.textContent === "打开项目运行" && !node.hidden && !node.disabled)')
    assert.equal(await browser.evaluate('__calls.find(call=>call.command === "ai_project_save").args.request.destination'), '/custom-projects')
    assert.equal(await browser.evaluate('document.querySelector("#project-save-directory").disabled'), true)
    assert.equal(await browser.evaluate('[...document.querySelectorAll(".project-proposal button")].find(node=>node.textContent === "生成 / 刷新项目文档").disabled'), true)
    assert.deepEqual(browser.exceptions, [])
  } finally { await browser.close() }
})
