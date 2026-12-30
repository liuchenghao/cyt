import test from 'node:test'
import assert from 'node:assert/strict'
import { openBrowser } from './browser.mjs'
import { fixture } from './ui-fixture.mjs'

async function showRequirements(browser) {
  await browser.evaluate(`__click('生成',document.querySelector('.workspace-nav'))`)
  await browser.waitFor('document.querySelector(".generation-skill").options.length === 2')
  await browser.evaluate(`document.querySelector('.generation-source input[value=requirements]').click()`)
}

const selectFile = (name, content) => `{
  const transfer=new DataTransfer(); transfer.items.add(new File([${JSON.stringify(content)}],${JSON.stringify(name)},{type:'text/plain'}));
  const input=document.querySelector('.generation-upload input[type=file]'); input.files=transfer.files; input.dispatchEvent(new Event('change',{bubbles:true}));
}`

test('requirement label, upload text and Chinese file button share a row on wide and narrow screens', { timeout: 30000 }, async () => {
  const browser=await openBrowser(fixture,{width:1440,height:1000})
  try {
    await showRequirements(browser)
    assert.equal(await browser.evaluate('document.querySelector(".generation-file-name").textContent'),'未选择文件')
    assert.equal(await browser.evaluate('document.querySelector(".generation-upload input").hidden'),true)
    await browser.evaluate(selectFile('需求说明-很长的文件名称'.repeat(8)+'.txt','需求正文'))
    await browser.waitFor('document.querySelector(".generation-file-name").textContent.includes("需求说明") && !document.querySelector(".generation-upload button").disabled')
    for(const width of [1440,960,800,700,640,540]) {
      await browser.setViewport({width,height:900})
      const layout=await browser.evaluate(`(() => {
        const root=document.querySelector('.generation-requirements'), heading=root.querySelector('.generation-requirements-heading');
        const rect=node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,height:r.height,center:r.top+r.height/2}};
        return {label:rect(heading.querySelector('label')),upload:rect(heading.querySelector('.generation-upload > span')),button:rect(heading.querySelector('button')),
          input:rect(root.querySelector('textarea')),overflow:root.scrollWidth-root.clientWidth,text:heading.querySelector('button').textContent};
      })()`)
      assert.equal(layout.text,'选择文件')
      assert.ok(Math.abs(layout.label.center-layout.upload.center)<=1,`${width}px: requirement and upload labels share a row`)
      assert.ok(Math.abs(layout.label.center-layout.button.center)<=1,`${width}px: Chinese choose-file button shares the heading row`)
      assert.ok(layout.label.right<layout.upload.left && layout.upload.right<layout.button.left,'upload text and button are to the right of requirement label')
      assert.ok(layout.input.top>layout.button.bottom,'textarea stays below the heading')
      assert.equal(layout.button.height,21)
      assert.ok(layout.overflow<=1,`${width}px: long file names must not overflow`)
    }
    assert.equal(await browser.evaluate('document.querySelector("label[for=generation-requirements]").control.getAttribute("aria-label")'),'需求文档文字')
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('Chinese chooser triggers file input, imports content for generation and resets its displayed name', { timeout: 30000 }, async()=>{
  const browser=await openBrowser(fixture)
  try {
    await showRequirements(browser)
    await browser.evaluate(`document.querySelector('.generation-upload input').click=()=>{window.__chooseClicked=true};__click('选择文件',document.querySelector('.generation-upload'))`)
    assert.equal(await browser.evaluate('window.__chooseClicked'),true)
    await browser.evaluate(selectFile('中文需求.txt','页面包含可确认的标题。'))
    await browser.waitFor('document.querySelector(".generation-file-name").textContent === "中文需求.txt" && !document.querySelector(".generation-upload button").disabled')
    assert.equal(await browser.evaluate('document.querySelector("[aria-label=需求文档文字]").value'),'页面包含可确认的标题。')
    assert.equal(await browser.evaluate('document.querySelector(".generation-file-name").title'),'中文需求.txt')
    await browser.evaluate(`__submit(document.querySelector('.project-generator'))`)
    await browser.waitFor('!document.querySelector(".project-proposal").hidden')
    assert.equal(await browser.evaluate('__calls.find(call=>call.command === "ai_project_generate").args.request.requirementsText'),'页面包含可确认的标题。')
    await browser.evaluate(`__click('重置',document.querySelector('.generation-heading'))`)
    assert.equal(await browser.evaluate('document.querySelector(".generation-file-name").textContent'),'未选择文件')
    assert.equal(await browser.evaluate('document.querySelector(".generation-file-name").title'),'')
    assert.equal(await browser.evaluate('document.querySelector(".generation-upload input").value'),'')
    assert.equal(await browser.evaluate('document.querySelector("[aria-label=需求文档文字]").value'),'')
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('imports more than 1 MiB without duplicating the body into instructions, and blocks the chooser during reads', { timeout: 30000 }, async()=>{
  const browser=await openBrowser(fixture)
  try {
    await showRequirements(browser)
    const text='需求正文'.repeat(90000)
    assert.ok(Buffer.byteLength(text)>1024*1024)
    await browser.evaluate(selectFile('完整需求.txt',text))
    await browser.waitFor('document.querySelector("[data-generation-feedback]").textContent.includes("已读取需求文档")')
    assert.equal(await browser.evaluate('document.querySelector("[aria-label=需求文档文字]").value'),text)
    await browser.evaluate(`__submit(document.querySelector('.project-generator'))`)
    await browser.waitFor('!document.querySelector(".project-proposal").hidden')
    const request=await browser.evaluate('__calls.find(call=>call.command==="ai_project_generate").args.request')
    assert.equal(request.requirementsText,text)
    assert.equal(request.instruction,'根据所选依据生成 ttt 测试用例。')
    await browser.evaluate(selectFile('正文过长.txt','x'.repeat(500001)))
    await browser.waitFor('document.querySelector("[data-generation-feedback]").textContent.includes("单次处理上限")')
    assert.equal(await browser.evaluate('document.querySelector("[aria-label=需求文档文字]").value'),text)
    await browser.evaluate(`File.prototype.text=()=>new Promise(resolve=>window.__finishRead=resolve)`)
    await browser.evaluate(selectFile('读取中.txt','新的正文'))
    await browser.waitFor('Boolean(window.__finishRead)')
    assert.equal(await browser.evaluate('document.querySelector(".generation-upload button").disabled'),true)
    assert.equal(await browser.evaluate('document.querySelector(".generation-upload input").disabled'),true)
    await browser.evaluate(`__finishRead('读取后的正文')`)
    await browser.waitFor('!document.querySelector(".generation-upload button").disabled')
    assert.equal(await browser.evaluate('document.querySelector("[aria-label=需求文档文字]").value'),'读取后的正文')
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})

test('Word and HTML imports send bytes to Node, retain source locations and preserve text on parse failure',{timeout:30000},async()=>{
  const source=fixture.replace("else if (command === 'ai_cypress_status')",`else if(command==='ai_requirements_parse'){
    if(args.request.name==='损坏.docx')return new Response(JSON.stringify({ok:false,error:'DOCX 文件格式不匹配'}),{status:400});
    data={text:'来源文件：'+args.request.name+'\\n[P0001] 密码为空时禁止提交',warnings:['图片未进行 OCR']};
  }
  else if (command === 'ai_cypress_status')`)
  assert.notEqual(source,fixture)
  const browser=await openBrowser(source)
  try {
    await showRequirements(browser)
    for(const name of ['需求.doc','需求.docx','需求.html']) {
      await browser.evaluate(selectFile(name,'文档字节'))
      await browser.waitFor(`document.querySelector('[aria-label=需求文档文字]').value.includes(${JSON.stringify(name)})`)
      assert.match(await browser.evaluate('document.querySelector("[data-generation-feedback]").textContent'),/OCR/)
    }
    const calls=await browser.evaluate('__calls.filter(call=>call.command==="ai_requirements_parse")')
    assert.equal(calls.length,3)
    for(const call of calls)assert.equal(Buffer.from(call.args.request.content,'base64').toString(),'文档字节')
    const previous=await browser.evaluate('document.querySelector("[aria-label=需求文档文字]").value')
    await browser.evaluate(selectFile('损坏.docx','invalid'))
    await browser.waitFor('document.querySelector("[data-generation-feedback]").textContent.includes("格式不匹配")')
    assert.equal(await browser.evaluate('document.querySelector("[aria-label=需求文档文字]").value'),previous)
    assert.deepEqual(browser.exceptions,[])
  }finally{await browser.close()}
})
