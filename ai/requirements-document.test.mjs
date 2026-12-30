import test from 'node:test'
import assert from 'node:assert/strict'
import { zipSync, strToU8 } from 'fflate'
import iconv from 'iconv-lite'
import fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import { parseRequirementsDocument } from './requirements-document.mjs'
import { REQUIREMENTS_FILE_BYTES } from './requirements-limits.mjs'

const parse = (name,content) => parseRequirementsDocument({name,content:Buffer.from(content).toString('base64')})
function docx(body) {
  return zipSync({
    '[Content_Types].xml':strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    'word/document.xml':strToU8(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`),
  })
}

test('HTML import preserves Chinese headings, table conditions and source paragraph IDs without scripts', async()=>{
  const result=await parse('验收.html','<html><body><h1>登录需求</h1><p>密码至少8位</p><table><tr><th>条件</th><th>预期</th></tr><tr><td>密码为空</td><td>禁止提交</td></tr></table><script>fetch("https://must-not-request.invalid/")</script></body></html>')
  assert.match(result.text,/来源文件：验收.html/)
  assert.match(result.text,/P0002 · 登录需求.*密码至少8位/)
  assert.match(result.text,/密码为空 \| 禁止提交/)
  assert.equal(result.text.includes('fetch'),false)
  assert.equal(result.sha256.length,64)
  assert.equal(result.blocks.length,4)
})

test('DOCX import retains paragraphs and table cell relationships', async()=>{
  const result=await parse('需求.docx',docx('<w:p><w:r><w:t>登录需求</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>密码为空</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>禁止提交</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'))
  assert.match(result.text,/登录需求/)
  assert.match(result.text,/密码为空 \| 禁止提交/)
  assert.ok(result.warnings.some(text=>text.includes('OCR')))
})

test('legacy HTML-as-DOC and declared GBK HTML are decoded locally', async()=>{
  const bytes=iconv.encode('<html><head><meta charset="gbk"></head><body><h2>中文需求</h2><p>不允许空白密码</p></body></html>','gbk')
  const html=await parse('旧需求.htm',bytes)
  const doc=await parse('旧需求.doc',bytes)
  assert.match(html.text,/不允许空白密码/)
  assert.match(doc.text,/不允许空白密码/)
  assert.match(doc.warnings.join(''),/实际为 HTML/)
})

test('binary Word 97 DOC extracts authored Chinese requirements without external tools', async()=>{
  const result=await parse('登录需求.doc',fs.readFileSync(new URL('./test-fixtures/requirements/login.doc',import.meta.url)))
  assert.match(result.text,/密码至少8位/)
  assert.match(result.text,/密码为空时禁止提交/)
  assert.match(result.text,/P0003/)
  assert.match(result.warnings.join(''),/表格/)
})

test('HTML retains text around nested lists and line breaks in document order',async()=>{
  const result=await parse('嵌套.html','<h2>流程</h2><div>提交前<p>验证密码</p>提交后<ul><li>失败原因<ul><li>密码为空</li></ul>可重试</li></ul><p>第一行<br>第二行</p></div>')
  assert.deepEqual(result.blocks.map(block=>block.text),['流程','提交前','验证密码','提交后','失败原因','密码为空','可重试','第一行\n第二行'])
})

test('requirements above 1 MiB retain all Chinese text, and DOCX media above 4 MiB does not count as body text',async()=>{
  const text='需求正文'.repeat(90000)
  assert.ok(Buffer.byteLength(text)>1024*1024)
  assert.equal((await parse('长需求.txt',text)).text,text)
  const base=docx('<w:p><w:r><w:t>允许上传附件，失败时保留已填内容</w:t></w:r></w:p>')
  const { unzipSync }=await import('fflate')
  const bytes=zipSync({...unzipSync(base),'word/media/image1.png':randomBytes(5*1024*1024)},{level:0})
  assert.ok(bytes.length>4*1024*1024)
  const result=await parse('带附件需求.docx',bytes)
  assert.match(result.text,/允许上传附件，失败时保留已填内容/)
  assert.match(result.warnings.join(''),/OCR/)
})

test('corrupt, empty and oversized requirements fail instead of producing empty or binary text', async()=>{
  await assert.rejects(parse('损坏.docx','binary word data'),/格式不匹配/)
  await assert.rejects(parse('损坏.doc','not a doc'),/另存为/)
  await assert.rejects(parse('空.html','<html><script>1</script></html>'),/未提取到/)
  await assert.rejects(parse('过长.txt','x'.repeat(500001)),/500000/)
  assert.throws(()=>parseRequirementsDocument({name:'过大.docx',content:'A'.repeat(Math.ceil(REQUIREMENTS_FILE_BYTES/3)*4+4)}),/50 MiB/)
  for(const content of ['####','abcd=','a===','ab=c',' YQ==','YR==']) {
    assert.throws(()=>parseRequirementsDocument({name:'错误.txt',content}),/Base64/)
  }
  await assert.rejects(parse('错误.docx',zipSync({'content.xml':strToU8('wrong format')})),/正文结构/)
  // Declare a huge expanded media entry; reject from its directory before decompression.
  const bomb=Buffer.from(zipSync({'word/media/image.png':strToU8('small')},{level:0}))
  const directory=bomb.indexOf(Buffer.from([0x50,0x4b,0x01,0x02]))
  bomb.writeUInt32LE(101*1024*1024,directory+24)
  await assert.rejects(parse('过大解压.docx',bomb),/解压内容超过 100 MiB/)
})
