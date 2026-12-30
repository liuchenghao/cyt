import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { zipSync, strToU8 } from 'fflate'
import { Resvg } from '@resvg/resvg-js'

const right = 'org.xmind.ui.logic.right'
const id = () => randomUUID().replaceAll('-', '').slice(0, 26)
const xml = value => String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[char]))

export function buildXmind(tree) {
  if (!tree.sheets?.length) throw new Error('XMind sheets 为空')
  function jsonTopic(node) {
    return {id:id(), class:'topic', title:node.title, structureClass:right,
      ...(node.note ? {notes:{plain:{content:node.note}}} : {}),
      ...(node.label ? {labels:[node.label]} : {}),
      ...(node.children?.length ? {children:{attached:node.children.map(jsonTopic)}} : {})}
  }
  function xmlTopic(node) {
    return `<topic id="${id()}" structure-class="${right}"><title>${xml(node.title)}</title>` +
      (node.label ? `<labels><label>${xml(node.label)}</label></labels>` : '') +
      (node.note ? `<notes><plain>${xml(node.note)}</plain></notes>` : '') +
      (node.children?.length ? `<children><topics type="attached">${node.children.map(xmlTopic).join('')}</topics></children>` : '') + '</topic>'
  }
  const header = '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n'
  const entries = {
    'content.json': JSON.stringify(tree.sheets.map(sheet => ({id:id(), class:'sheet', title:sheet.title, rootTopic:jsonTopic(sheet.root)}))),
    'content.xml': header + `<xmap-content xmlns="urn:xmind:xmap:xmlns:content:2.0" version="2.0">${tree.sheets.map(sheet => `<sheet id="${id()}">${xmlTopic(sheet.root)}<title>${xml(sheet.title)}</title></sheet>`).join('')}</xmap-content>`,
    'metadata.json': JSON.stringify({dataStructureVersion:'2', layoutEngineVersion:'3', creator:{name:'ttt',version:'1.0.0'}}),
    'meta.xml': header + '<meta xmlns="urn:xmind:xmap:xmlns:meta:2.0" version="2.0"><Creator><Name>ttt</Name><Version>1.0.0</Version></Creator></meta>',
  }
  entries['manifest.json'] = JSON.stringify({'file-entries':Object.fromEntries(Object.keys(entries).map(name => [name, {}]))})
  entries['META-INF/manifest.xml'] = header + `<manifest xmlns="urn:xmind:xmap:xmlns:manifest:1.0">${Object.keys(entries).map(name => `<file-entry full-path="${name}" media-type="${name.endsWith('.json')?'application/json':'text/xml'}"/>`).join('')}<file-entry full-path="META-INF/" media-type=""/><file-entry full-path="META-INF/manifest.xml" media-type="text/xml"/></manifest>`
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(entries).map(([name, value]) => [name, strToU8(value)])), {level:6}))
}

function wrapped(text, width, size, limit = Infinity) {
  const lines = []; let line = '', used = 0
  for (const char of String(text)) {
    const advance = char.codePointAt(0) < 256 ? size * 0.62 : size
    if (char === '\n' || used + advance > width) {
      lines.push(line); line = ''; used = 0
      if (lines.length === limit) { lines[limit-1] += '…'; return lines }
    }
    if (char !== '\n') { line += char; used += advance }
  }
  if (line) lines.push(line)
  return lines
}

const textLines = (lines,x,y,size=18,color='#253750',gap=28) => lines.map((line,index)=>`<text x="${x}" y="${y+index*gap}" font-size="${size}" fill="${color}">${xml(line)}</text>`).join('')

export function renderFlowSvg(diagram) {
  if(diagram.business)return renderBusinessFlow(diagram)
  if (!diagram.nodes?.length || diagram.nodes.length > 1000) throw new Error('流程图只支持 1 至 1000 个用例节点，请拆分项目')
  if (!diagram.execution) {
    // Compatibility for standalone diagrams; every line contributes to the box height.
    const cards=diagram.nodes.map(node=>wrapped(node,1320,18))
    const height=Math.max(320,cards.reduce((sum,lines)=>sum+Math.max(110,lines.length*26+34)+24,80)),middle=height/2
    let top=40
    const nodes=cards.map(lines=>{
      const h=Math.max(110,lines.length*26+34),center=top+h/2
      const node=`<path d="M300 ${middle}H335V${center}H380" fill="none" stroke="#7890ad" stroke-width="2"/><path d="M380 ${center}l-11 -6v12z" fill="#7890ad"/><rect x="385" y="${top}" width="1380" height="${h}" rx="10" fill="#f5f8fc" stroke="#a9bacf"/>${textLines(lines,405,top+30)}`
      top+=h+24;return node
    }).join('')
    const titleLines=wrapped(diagram.title,235,23),titleHeight=Math.max(130,titleLines.length*30+30)
    return svgDocument(1800,height,`<rect x="25" y="${middle-titleHeight/2}" width="275" height="${titleHeight}" rx="12" fill="#e8f1ff" stroke="#5479ae"/>${textLines(titleLines,45,middle-titleHeight/2+32,23)}${nodes}`)
  }
  throw new Error('流程图需要页面与用例关系数据，请重新生成项目文档')
}

function renderBusinessFlow(diagram) {
  if(!diagram.records?.length||diagram.records.length>1000)throw new Error('流程图只支持 1 至 1000 条用例，请按模块拆分')
  const width=2400,caseX=550,caseWidth=1810,pageX=40,pageWidth=420
  const heading=wrapped(diagram.title,width-80,30)
  const legend=wrapped('页面 → 关联用例 → 前置 / 操作 / 断言 / 清理。箭头表示用例内的规格顺序；虚线仅表示页面关联。各用例独立，编号不代表跨脚本依赖或实际调度。未执行；隐式跳转和动态路径需核验。',width-80,19)
  let content=textLines(heading,40,48,30)+textLines(legend,40,68+heading.length*40,19,'#52657e')
  let top=95+heading.length*40+legend.length*28
  for(const page of diagram.pages||[]) {
    const lines=wrapped(`页面关联：${page.title} → ${(page.cases||[]).join('、')}`,width-80,19)
    content+=textLines(lines,40,top,19,'#315f91')
    top+=lines.length*28+8
  }
  top+=20
  const box=(fields,boxWidth,padding=22)=>{
    const lines=fields.map(field=>({...field,lines:wrapped(field.text,boxWidth-padding*2,field.size||19)}))
    return {lines,height:lines.reduce((sum,field)=>sum+field.lines.length*28+10,padding*2)}
  }
  const body=(card,x,y)=>{
    let lineY=y+42
    return card.lines.map(field=>{const result=textLines(field.lines,x+22,lineY,field.size||19,field.color);lineY+=field.lines.length*28+10;return result}).join('')
  }
  for(const record of diagram.records) {
    const route=record.pages.map(page=>page.title).join(' → ')
    const header=box([{text:`${record.id} · ${record.title}`,size:25,color:'#163a69'},
      {text:`模块：${record.module} / ${record.feature}    优先级：${record.priority||'待评定'}    状态：未执行`},
      {text:`用例说明：${record.narrative.description}`},
      ...(record.preconditions.length?[{text:`环境与测试数据：${record.preconditions.join('；')}`}]:[]),
      {text:`显式页面访问顺序：${route}`}],caseWidth)
    const events=record.sequence.map(event=>({...box([{text:event.text,color:event.kind==='assertion'?'#246541':'#253750'}],caseWidth-64),kind:event.kind}))
    const footer=box([{text:'结束：预期核验汇总（在上方对应步骤核验，尚未执行）',size:21,color:'#163a69'},...record.narrative.expected.map((text,index)=>({text:`${index+1}. ${text}`}))],caseWidth-64)
    const uniquePages=[...new Map(record.pages.map(page=>[page.key,page])).values()]
    const pageCards=uniquePages.map(page=>box([{text:'被测页面',size:21,color:'#163a69'},{text:page.title},{text:`关联：${record.id}`}],pageWidth))
    const pageHeight=pageCards.reduce((sum,card)=>sum+card.height+24,0)
    const caseHeight=header.height+events.reduce((sum,event)=>sum+event.height+32,0)+footer.height+56
    const rowHeight=Math.max(caseHeight,pageHeight)
    if((top+rowHeight+50)*width>60_000_000)throw new Error('流程图完整内容超过单张图片渲染预算，请按模块拆分项目；不会截断步骤或预期')
    content+=`<rect x="${caseX}" y="${top}" width="${caseWidth}" height="${caseHeight}" rx="12" fill="#f5f8fc" stroke="#8ea8ca"/>`+body(header,caseX,top)
    let pageY=top
    for(const card of pageCards){
      const center=pageY+card.height/2
      content+=`<rect x="${pageX}" y="${pageY}" width="${pageWidth}" height="${card.height}" rx="12" fill="#e8f1ff" stroke="#8ea8ca"/>${body(card,pageX,pageY)}<path d="M460 ${center}H512V${top+header.height/2}H540" fill="none" stroke="#7890ad" stroke-width="2" stroke-dasharray="6 5"/><path d="M550 ${top+header.height/2}l-11 -6v12z" fill="#7890ad"/>`
      pageY+=card.height+24
    }
    let eventY=top+header.height+12
    const middle=caseX+caseWidth/2
    for(const card of [...events,footer]){
      content+=`<path d="M${middle} ${eventY-24}V${eventY-8}" stroke="#7890ad" stroke-width="2"/><path d="M${middle} ${eventY}l-6 -10h12z" fill="#7890ad"/><rect x="${caseX+32}" y="${eventY}" width="${caseWidth-64}" height="${card.height}" rx="8" fill="${card.kind==='assertion'?'#edf7ef':'white'}" stroke="#b8c7d9"/>`+body(card,caseX+32,eventY)
      eventY+=card.height+32
    }
    top+=rowHeight+48
  }
  return svgDocument(width,top+20,content)
}

function svgDocument(width,height,content) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="white"/><g font-family="Heiti SC,Microsoft YaHei,Noto Sans CJK SC,sans-serif">${content}</g></svg>`
}

export function renderFlowPng(diagram) {
  const fonts = ['/System/Library/Fonts/STHeiti Light.ttc','/System/Library/Fonts/PingFang.ttc',
    'C:/Windows/Fonts/msyh.ttc','/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'].filter(file => fs.existsSync(file))
  if (!fonts.length) throw new Error('流程图渲染需要中文字体，请安装 Noto Sans CJK 或使用系统中文字体')
  const svg = renderFlowSvg(diagram)
  return Buffer.from(new Resvg(svg, {font:{fontFiles:fonts,loadSystemFonts:false}}).render().asPng())
}
