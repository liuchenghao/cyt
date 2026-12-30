import { parentPort, workerData } from 'node:worker_threads'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { load } from 'cheerio'
import mammoth from 'mammoth'
import WordExtractor from 'word-extractor'
import iconv from 'iconv-lite'
import { unzipSync } from 'fflate'
import { REQUIREMENTS_EXPANDED_BYTES, REQUIREMENTS_TEXT_CHARS, REQUIREMENTS_TEXT_ERROR } from './requirements-limits.mjs'

const clean = value => String(value).replace(/\u0000/g,'').replace(/[\t \r]+/g,' ').trim()
function decode(bytes, html = false) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return iconv.decode(bytes,'utf16-le')
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return iconv.decode(bytes,'utf16-be')
  const charset = html && bytes.subarray(0,4096).toString('latin1').match(/charset\s*=\s*["']?\s*([\w-]+)/i)?.[1]
  if (charset && iconv.encodingExists(charset)) return iconv.decode(bytes,charset)
  try {return new TextDecoder('utf-8',{fatal:true}).decode(bytes)} catch {return iconv.decode(bytes,'gb18030')}
}

function htmlBlocks(html) {
  const $ = load(html)
  $('script,style,noscript,template,iframe,object,embed,svg,canvas').remove()
  $('br').replaceWith('\n')
  const blocks = []; let section = ''
  const add=(kind,value)=>{
    const text=clean(value)
    if(!text)return
    if(kind==='heading')section=text
    blocks.push({kind,section,text})
  }
  function visit(element) {
    const tag=element.tagName, node=$(element)
    if(tag==='tr') {add('table-row',node.children('th,td').map((_,cell)=>clean($(cell).text()).replace(/\n+/g,' / ')).get().join(' | '));return}
    if(/^h[1-6]$/.test(tag)){add('heading',node.text());return}
    let pending=''
    for(const child of element.children || []) {
      if(child.type==='text') {pending+=child.data;continue}
      if(child.type!=='tag')continue
      if(/^(?:p|li|ul|ol|tr|table|thead|tbody|tfoot|pre|div|section|article|h[1-6])$/.test(child.tagName)) {
        add('paragraph',pending);pending='';visit(child)
      } else pending+=$(child).text()
    }
    add('paragraph',pending)
  }
  visit($('body')[0])
  return blocks.map((block,index)=>({...block,id:`P${String(index+1).padStart(4,'0')}`}))
}

async function parse() {
  const {name} = workerData, bytes=Buffer.from(workerData.bytes), extension=path.extname(name).toLowerCase()
  const warnings=[]; let blocks, text
  if (extension === '.docx') {
    if (bytes.subarray(0,2).toString() !== 'PK') throw new Error('DOCX 文件格式不匹配或已加密，请另存为未加密的 DOCX')
    let expanded=0, count=0
    const files=unzipSync(bytes,{filter:file=>{
      expanded+=file.originalSize; count++
      if (expanded > REQUIREMENTS_EXPANDED_BYTES || count > 2000) throw new Error('DOCX 解压内容超过 100 MiB 或 2000 条目，请拆分文档')
      return ['word/document.xml','[Content_Types].xml'].includes(file.name)
    }})
    if (!files['word/document.xml'] || !files['[Content_Types].xml']) throw new Error('DOCX 缺少 Word 正文结构')
    const converted=await mammoth.convertToHtml({buffer:bytes},{externalFileAccess:false,convertImage:mammoth.images.imgElement(async()=>({src:''}))})
    blocks=htmlBlocks(converted.value)
    if (converted.messages.length) warnings.push('部分 Word 格式无法完整转换，请核对原文。')
    warnings.push('图片未进行 OCR；复杂排版、批注和修订内容请对照原文核验。')
  } else if (extension === '.doc') {
    if (bytes.subarray(0,8).toString('hex') === 'd0cf11e0a1b11ae1') {
      const document=await new WordExtractor().extract(bytes)
      blocks=document.getBody({filterUnicode:false}).split(/\n+/).map(clean).filter(Boolean).map((text,index)=>({id:`P${String(index+1).padStart(4,'0')}`,kind:'paragraph',section:'',text}))
      warnings.push('DOC 按正文段落提取；表格层级、图片、批注和复杂对象可能缺失，建议另存为 DOCX 后核对。')
    } else if (/<(?:!doctype\s+html|html|head|body)\b/i.test(bytes.subarray(0,4096).toString())) {
      blocks=htmlBlocks(decode(bytes,true)); warnings.push('此 DOC 实际为 HTML，已按 HTML 解析。')
    } else throw new Error('不支持此 DOC 内容，请在 Word 中另存为未加密的 DOCX 后上传')
  } else if (/^\.html?$/.test(extension)) blocks=htmlBlocks(decode(bytes,true))
  else text=decode(bytes)
  if (blocks) text=`来源文件：${name}\n\n`+blocks.map(block=>`[${block.id}${block.section?` · ${block.section}`:''}${block.kind === 'table-row'?' · 表格行':''}] ${block.text}`).join('\n\n')
  if (!text?.trim() || (blocks && !blocks.length)) throw new Error('未提取到需求正文；图片文档需要先进行 OCR')
  if(warnings.length)text+=`\n\n解析注意（不属于需求原文）：\n${warnings.map(warning=>`- ${warning}`).join('\n')}`
  if (text.length > REQUIREMENTS_TEXT_CHARS) throw new Error(REQUIREMENTS_TEXT_ERROR)
  return {name,text,blocks:blocks || [],warnings,sha256:createHash('sha256').update(bytes).digest('hex')}
}
try {parentPort.postMessage(await parse())}
catch(error) {parentPort.postMessage({error:`需求文档解析失败：${String(error.message || error).slice(0,400)}`})}
