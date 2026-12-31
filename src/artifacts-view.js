import { el } from './ui.js'

export function createArtifactsView(title) {
  const root=el('details','artifacts-view card')
  root.hidden=true
  root.append(el('summary',null,title))
  const body=el('div','artifacts-body')
  root.append(body)
  function show(files=[],directory='',error='') {
    body.replaceChildren()
    root.hidden=!files.length&&!error
    if(root.hidden)return
    body.append(el('p','muted',directory?`保存位置：${directory}`:'以下交付物会随项目一起保存。'))
    if(error)body.append(el('p','form-notice bad',`产物生成失败：${error}`))
    const pageCount=files.filter(file=>file.mime==='image/png').length
    let page=0
    for(const file of files) {
      const item=el('details','artifact-file source-review')
      item.append(el('summary',null,file.path))
      if(file.mime==='image/png'&&file.encoding==='base64') {
        page++
        const image=el('img','artifact-image')
        image.alt=pageCount>1?`项目流程图 · 第 ${page}/${pageCount} 页`:'项目流程图'
        if(pageCount>1)item.firstElementChild.textContent=`${image.alt} · ${file.path}`
        const preview=()=>{
          if(item.open)image.src=`data:image/png;base64,${file.content}`
          else image.removeAttribute('src')
        }
        item.append(image);item.open=page===1
        preview()
        item.addEventListener('toggle',preview)
      } else if(file.mime==='text/html') {
        const frame=el('iframe','artifact-html');frame.title='测试报告 HTML';frame.setAttribute('sandbox','');frame.srcdoc=file.content
        item.append(frame)
      } else if(file.mime==='application/x-xmind') {
        item.append(el('p','muted','XMind 文件已准备，包含操作流程和测试用例两张画布；保存项目后可从上方路径打开。'))
      } else item.append(el('pre','source-code',file.content))
      body.append(item)
    }
  }
  return {root,show,clear(){body.replaceChildren();root.hidden=true}}
}
