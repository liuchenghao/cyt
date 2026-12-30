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

function wrapped(text, width, size, limit) {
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

export function renderFlowPng(diagram) {
  if (!diagram.nodes?.length || diagram.nodes.length > 50) throw new Error('流程图只支持 1 至 50 个规格节点')
  const fonts = ['/System/Library/Fonts/STHeiti Light.ttc','/System/Library/Fonts/PingFang.ttc',
    'C:/Windows/Fonts/msyh.ttc','/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'].filter(file => fs.existsSync(file))
  if (!fonts.length) throw new Error('流程图渲染需要中文字体，请安装 Noto Sans CJK 或使用系统中文字体')
  const height = Math.max(320, diagram.nodes.length * 140 + 80), middle = height / 2
  const text = (value, x, y, size, width, limit, gap) => wrapped(value, width, size, limit).map((line, index) => `<text x="${x}" y="${y+index*gap}" font-size="${size}" fill="#253750">${xml(line)}</text>`).join('')
  const nodes = diagram.nodes.map((node, index) => {
    const top = 40 + index * 140, center = top + 55
    return `<path d="M300 ${middle}H335V${center}H380" fill="none" stroke="#7890ad" stroke-width="2"/><path d="M380 ${center}l-11 -6v12z" fill="#7890ad"/><rect x="385" y="${top}" width="1380" height="110" rx="10" fill="#f5f8fc" stroke="#a9bacf" stroke-width="2"/>${text(node,405,top+28,18,1320,4,23)}`
  }).join('')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1800" height="${height}"><rect width="100%" height="100%" fill="white"/><g font-family="Heiti SC,Microsoft YaHei,Noto Sans CJK SC,sans-serif"><rect x="25" y="${middle-65}" width="275" height="130" rx="12" fill="#e8f1ff" stroke="#5479ae" stroke-width="2"/>${text(diagram.title,45,middle-22,23,235,3,30)}${nodes}</g></svg>`
  return Buffer.from(new Resvg(svg, {font:{fontFiles:fonts,loadSystemFonts:false}}).render().asPng())
}
