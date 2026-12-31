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
  if(diagram.business)return businessFlowPages(diagram,Infinity).next().value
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

const width=2400,caseX=550,caseWidth=1810,pageX=40,pageWidth=420
const maxHeight=Math.floor(60_000_000/width)
const pageTop=60,rowGap=48,bottom=12
const introAllowance=320
const maxRowHeight=maxHeight-pageTop-rowGap-bottom-introAllowance
const maxCardHeight=maxRowHeight-160

function boxes(fields,boxWidth,kind) {
  const cards=[]
  let card={lines:[],height:44,kind}
  for(const {text,size=19,color} of fields) {
    const lines=wrapped(text,boxWidth-44,size)
    for(let start=0;start<lines.length;) {
      const room=Math.floor((maxCardHeight-card.height-10)/28)
      if(room<1) {
        cards.push(card)
        card={lines:[],height:44,kind}
        continue
      }
      const part=lines.slice(start,start+room)
      card.lines.push({lines:part,size,color})
      card.height+=part.length*28+10
      start+=part.length
    }
  }
  cards.push(card)
  return cards
}

function body(card,x,y) {
  let lineY=y+42
  return card.lines.map(field=>{const result=textLines(field.lines,x+22,lineY,field.size,field.color);lineY+=field.lines.length*28+10;return result}).join('')
}

function* caseRows(record) {
    const route=record.pages.map(page=>page.title).join(' → ')
    const [first,...remaining]=boxes([{text:`${record.id} · ${record.title}`,size:25,color:'#163a69'},
      {text:`模块：${record.module} / ${record.feature}    优先级：${record.priority||'待评定'}    状态：未执行`},
      {text:`用例说明：${record.narrative.description}`},
      ...(record.preconditions.length?[{text:`环境与测试数据：${record.preconditions.join('；')}`}]:[]),
      {text:`显式页面访问顺序：${route}`}],caseWidth)
    const events=record.sequence.flatMap(event=>boxes([{text:event.text,color:event.kind==='assertion'?'#246541':'#253750'}],caseWidth-64,event.kind))
    const footer=boxes([{text:'结束：预期核验汇总（在上方对应步骤核验，尚未执行）',size:21,color:'#163a69'},...record.narrative.expected.map((text,index)=>({text:`${index+1}. ${text}`}))],caseWidth-64)
    const uniquePages=[...new Map(record.pages.map(page=>[page.key,page])).values()]
    const pages=uniquePages.flatMap(page=>boxes([{text:'被测页面',size:21,color:'#163a69'},{text:page.title},{text:`关联：${record.id}`}],pageWidth))
    const steps=[...remaining,...events,...footer]
    let step=0,page=0,header=first
    while(step<steps.length||page<pages.length) {
      const startStep=step,startPage=page
      let caseHeight=header.height+24,pageHeight=0
      while(step<steps.length&&caseHeight+steps[step].height+32<=maxRowHeight)caseHeight+=steps[step++].height+32
      while(page<pages.length&&pageHeight+pages[page].height+24<=maxRowHeight)pageHeight+=pages[page++].height+24
      yield {header,caseHeight,events:steps.slice(startStep,step),pageCards:pages.slice(startPage,page),height:Math.max(caseHeight,pageHeight)}
      header=boxes([{text:`${record.id} · 接上页`,size:25,color:'#163a69'}],caseWidth)[0]
    }
}

function drawRow({header,caseHeight,events,pageCards},top) {
    let content=`<rect x="${caseX}" y="${top}" width="${caseWidth}" height="${caseHeight}" rx="12" fill="#f5f8fc" stroke="#8ea8ca"/>`+body(header,caseX,top)
    let pageY=top
    for(const card of pageCards){
      const center=pageY+card.height/2
      content+=`<rect x="${pageX}" y="${pageY}" width="${pageWidth}" height="${card.height}" rx="12" fill="#e8f1ff" stroke="#8ea8ca"/>${body(card,pageX,pageY)}<path d="M460 ${center}H512V${top+header.height/2}H540" fill="none" stroke="#7890ad" stroke-width="2" stroke-dasharray="6 5"/><path d="M550 ${top+header.height/2}l-11 -6v12z" fill="#7890ad"/>`
      pageY+=card.height+24
    }
    let eventY=top+header.height+12
    const middle=caseX+caseWidth/2
    for(const card of events){
      content+=`<path d="M${middle} ${eventY-24}V${eventY-8}" stroke="#7890ad" stroke-width="2"/><path d="M${middle} ${eventY}l-6 -10h12z" fill="#7890ad"/><rect x="${caseX+32}" y="${eventY}" width="${caseWidth-64}" height="${card.height}" rx="8" fill="${card.kind==='assertion'?'#edf7ef':'white'}" stroke="#b8c7d9"/>`+body(card,caseX+32,eventY)
      eventY+=card.height+32
    }
    return content
}

export function* businessFlowPages(diagram,heightLimit=maxHeight) {
  if(!diagram.records?.length||diagram.records.length>1000)throw new Error('流程图只支持 1 至 1000 条用例，请按模块拆分')
  const legend='页面 → 关联用例 → 前置 / 操作 / 断言 / 清理。箭头表示用例内的规格顺序；虚线仅表示页面关联。各用例独立，编号不代表跨脚本依赖或实际调度。未执行；隐式跳转和动态路径需核验。'
  const intro=[{text:diagram.title,size:30},{text:legend,color:'#52657e'},...(diagram.pages||[]).map(page=>({text:`页面关联：${page.title} → ${(page.cases||[]).join('、')}`,color:'#315f91'}))]
  let content='',top=pageTop,number=1
  function finish() {
    const result=svgDocument(width,top+bottom,`<text x="40" y="30" font-size="18" fill="#52657e">项目流程 · 第 ${number++} 页</text>`+content)
    content='';top=pageTop
    return result
  }
  for(const {text,size=19,color} of intro) {
    for(const line of wrapped(text,width-80,size)) {
      if(top+80>heightLimit)yield finish()
      content+=textLines([line],40,top+size,size,color)
      top+=size+10
    }
    top+=8
  }
  for(let index=0;index<diagram.records.length;) {
    const module=diagram.records[index].module
    const rows=[]
    do {
      rows.push(...caseRows(diagram.records[index++]))
    } while(index<diagram.records.length&&diagram.records[index].module===module)
    const groupHeight=rows.reduce((sum,row)=>sum+row.height+rowGap,0)
    if(top+groupHeight+bottom>heightLimit&&pageTop+groupHeight+bottom<=heightLimit)yield finish()
    for(const row of rows) {
      if(top+row.height+rowGap+bottom>heightLimit)yield finish()
      content+=drawRow(row,top)
      top+=row.height+rowGap
    }
  }
  yield finish()
}

function svgDocument(width,height,content) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="white"/><g font-family="Heiti SC,Microsoft YaHei,Noto Sans CJK SC,sans-serif">${content}</g></svg>`
}

export function renderFlowPng(diagram) {
  const pages=renderFlowPngPages(diagram)
  const first=pages.next().value
  if(!pages.next().done)throw new Error('多页流程图请使用 renderFlowPngPages')
  return first
}

export function* renderFlowPngPages(diagram) {
  const fonts = ['/System/Library/Fonts/STHeiti Light.ttc','/System/Library/Fonts/PingFang.ttc',
    'C:/Windows/Fonts/msyh.ttc','/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'].filter(file => fs.existsSync(file))
  if (!fonts.length) throw new Error('流程图渲染需要中文字体，请安装 Noto Sans CJK 或使用系统中文字体')
  const pages=diagram.business?businessFlowPages(diagram):[renderFlowSvg(diagram)]
  for(const svg of pages)yield new Resvg(svg, {font:{fontFiles:fonts,loadSystemFonts:false}}).render().asPng()
}
