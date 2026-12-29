// Fixed interpreter for serialized V5 plans. Never evals source or dispatches a
// property chosen by a spec. DOM reads use explicit native/jQuery operations.
function runV5(program, root, captured) {
  let budget = 20000, checks = [], tasks = [], returned = false, result
  const limit = 1024 * 1024
  const tick = () => { if (--budget < 0) throw Error('V5 计划超过 20000 步') }
  const size = v => { const s = JSON.stringify(v); if (s && new TextEncoder().encode(s).length > limit) throw Error('V5 结果超过 1 MiB'); return v }
  const array = v => { if (!Array.isArray(v) || v.length > 1000) throw Error('V5 需要最多 1000 项的数组'); return v }
  const collectionTag=Symbol('collection'),builtinTag=Symbol('builtin'),lambdaTag=Symbol('lambda'),localArrays=new WeakSet()
  const collection = nodes => ({ [collectionTag]: true, nodes: array(Array.from(nodes)) })
  const isNode = v => v instanceof Node
  const nodes = v => v?.[collectionTag] === true ? v.nodes : isNode(v) ? [v] : Array.isArray(v) && v.every(isNode) ? array(v) : null
  const safe = key => { if (['__proto__','prototype','constructor','__vue__'].includes(String(key)) || String(key).startsWith('$')) throw Error('V5 禁止此字段'); return key }
  const scope = parent => ({ parent, values: Object.create(null), mutable: new Set() })
  const lookup = (s,n) => { for (;s;s=s.parent) if (Object.prototype.hasOwnProperty.call(s.values,n)) return s; throw Error('V5 未声明变量 '+n) }
  const assign = (s,n,v) => { const owner=lookup(s,n);if(!owner.mutable.has(n))throw Error('V5 只能赋值局部 let');owner.values[n]=v;return v }
  const wrap = v => {
    if (v===undefined) return {defined:false}
    if(isNode(v)||v?.[collectionTag])return {defined:true,node:true}
    const missing=[]
    const copy=(x,path)=>{
      if(x===undefined){missing.push(path);return null}
      if(isNode(x))throw Error('V5 节点只能用于存在性或标量读取')
      if(x?.[collectionTag]===true)return {nodes:x.nodes.length}
      if(Array.isArray(x))return array(x).map((item,i)=>copy(item,[...path,i]))
      if(x?.[lambdaTag]||x?.[builtinTag]||x===window||x instanceof NodeList)throw Error('V5 结果必须为 JSON');if(x&&typeof x==='object'){const o=Object.create(null);for(const k of Object.keys(x))o[k]=copy(x[k],[...path,k]);return o}
      return x
    }
    return {defined:true,value:size(copy(v,[])),missing}
  }
  const member = (v,k) => {
    safe(k)
    if (v == null) throw Error('V5 读取中间字段为 null 或 undefined')
    if (v === window) { if (k==='document') return document; if(k==='location')return {pathname:location.pathname,href:location.href,origin:location.origin,search:location.search,hash:location.hash};throw Error('V5 不支持此窗口字段') }
    if (v?.[collectionTag]===true) { if (k==='length')return v.nodes.length; if (/^(0|[1-9]\d*)$/.test(String(k)))return v.nodes[Number(k)];throw Error('V5 不支持集合字段') }
    if (isNode(v)) { if(v===document&&k==='body')return document.body;if(['textContent','innerText','innerHTML','outerHTML','value','className'].includes(k))return v[k];throw Error('V5 不支持节点字段') }
    if ((Array.isArray(v)||typeof v==='string') && k==='length')return v.length
    if (v instanceof NodeList) {if(k==='length')return v.length;if (/^(0|[1-9]\d*)$/.test(String(k)))return v[Number(k)];throw Error('NodeList 只支持长度和下标')}
    if (typeof v==='object') return Object.prototype.hasOwnProperty.call(v,k)?v[k]:undefined
    if (typeof v==='string' && /^(0|[1-9]\d*)$/.test(String(k))){const c=v[Number(k)];if(c&&/[\uD800-\uDFFF]/.test(c))throw Error('V5 不支持单独读取代理字符');return c}
    return undefined
  }
  const number = v => {if(typeof v==='string'&&v.trim()!==''&&!/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(v.trim()))throw Error('V5 Number 只支持十进制');return integer(Number(v))}
  const integer = n => {if(!Number.isSafeInteger(n))throw Error('V5 计算结果必须为安全整数');return n}
  const invoke = (fn,args) => {
    tick(); if(!fn?.[lambdaTag])throw Error('V5 只能调用已编译纯函数')
    const local=scope(fn.scope)
    fn.ast.params.forEach((n,i)=>local.values[n]=i<args.length?args[i]:fn.ast.defaults?.[n])
    const value=body(fn.ast.body,local,false);return value?.returned?value.value:undefined
  }
  const method = (v,n,args) => {
    const ns=nodes(v)
    if(v?.[builtinTag]){
      if(v[builtinTag]==='yearPrefix'&&n==='test'&&typeof args[0]==='string')return /^\d{4}-/.test(args[0])
      if(v[builtinTag]==='Array'&&n==='from'){
        let a
        if(ns)a=ns.slice()
        else if(args[0]?.[collectionTag])a=args[0].nodes.slice()
        else if(args[0] instanceof NodeList)a=Array.from(args[0])
        else if(Array.isArray(args[0]))a=array(args[0]).slice()
        else {const length=args[0]?.length;if(!Number.isSafeInteger(length)||length<0||length>1000)throw Error('Array.from 长度必须为 0..1000');a=Array.from({length})}
        array(a);return size(args.length===2?a.map((x,i)=>invoke(args[1],[x,i])):a)
      }
      if(v[builtinTag]==='JSON'&&n==='stringify'){if(args.length!==1)throw Error('JSON.stringify 只接受一个参数');return size(JSON.stringify(args[0]))}
      if(v[builtinTag]==='Math'&&['floor','ceil','min','max'].includes(n)){if(!args.every(Number.isFinite))throw Error('Math 需要数值');return integer(n==='floor'?Math.floor(args[0]):n==='ceil'?Math.ceil(args[0]):n==='min'?Math.min(...args):Math.max(...args))}
      throw Error('V5 不支持内建方法')
    }
    if(ns && ['find','first','last','eq','filter','attr','text','html','val','css','hasClass'].includes(n) && v?.[collectionTag]){
      if(n==='find'&&typeof args[0]==='string')return collection(ns.flatMap(x=>Array.from(x.querySelectorAll(args[0]))))
      if(n==='filter'&&typeof args[0]==='string')return collection(ns.filter(x=>x.matches(args[0])))
      if(n==='first')return collection(ns.slice(0,1))
      if(n==='last')return collection(ns.slice(-1))
      if(n==='eq')return collection(ns.slice(args[0]<0?ns.length+args[0]:args[0],(args[0]<0?ns.length+args[0]:args[0])+1))
      if(n==='text')return ns.map(x=>x.textContent||'').join('')
      if(n==='html')return ns[0]?.innerHTML
      if(n==='val')return ns[0]?.value
      if(n==='attr')return ns[0]?.getAttribute(args[0])??undefined
      if(n==='hasClass')return !!ns[0]?.classList.contains(args[0])
      if(n==='css'&&args[0]==='display')return ns[0]?getComputedStyle(ns[0]).display:undefined
      throw Error('V5 不支持集合方法')
    }
    if(isNode(v)){
      if(typeof args[0]!=='string')throw Error('V5 DOM 查询需要文本参数')
      if(n==='querySelector')return v.querySelector(args[0])
      if(n==='querySelectorAll')return v.querySelectorAll(args[0])
      if(n==='getAttribute')return v.getAttribute(args[0])
      throw Error('V5 不支持节点调用')
    }
    if(Array.isArray(v)||v?.[collectionTag]){
      const a=array(v?.[collectionTag]?v.nodes:v)
      if(n==='each'||n==='forEach'){for(let i=0,length=a.length;i<length;i++){const result=invoke(args[0],n==='each'?[i,a[i]]:[a[i],i]);if(n==='each'&&result===false)break}return n==='each'?v:undefined}
      if(n==='map')return a.map((x,i)=>invoke(args[0],[x,i]))
      if(n==='filter')return a.filter((x,i)=>args[0]?.[builtinTag]==='Boolean'?!!x:invoke(args[0],[x,i]))
      if(n==='find')return a.find((x,i)=>invoke(args[0],[x,i]))
      if(n==='findIndex')return a.findIndex((x,i)=>invoke(args[0],[x,i]))
      if(n==='some')return a.some((x,i)=>invoke(args[0],[x,i]))
      if(n==='every')return a.every((x,i)=>invoke(args[0],[x,i]))
      if(n==='includes')return a.includes(args[0])
      if(n==='indexOf')return a.indexOf(args[0])
      if(n==='join')return a.join(args[0])
      if(n==='slice')return a.slice(...args)
      if(n==='push'){if(!localArrays.has(v))throw Error('V5 只能修改本回调创建的局部数组');if(a.length+args.length>1000)throw Error('V5 数组超过 1000 项');a.push(...args);size(a);return a.length}
    }
    if(typeof v==='string'){
      if(n==='trim')return v.trim()
      if(n==='includes'){const x=args[0];if(x!==null&&typeof x==='object'||typeof x==='function')throw Error('V5 转换只支持标量');if(typeof x==='number')integer(x);return v.includes(String(x))}
      if(n==='indexOf')return v.indexOf(args[0])
      if(n==='slice')return v.slice(...args)
      if(n==='replace'&&args[0]?.$regex==='space'&&args[1]===' ')return v.replace(/\s+/g,' ')
    }
    throw Error('V5 方法与读取类型不匹配：'+n)
  }
  const expr = (a,s) => {
    tick()
    switch(a.op){
      case 'lit': return JSON.parse(JSON.stringify(a.value))
      case 'undefined': return undefined
      case 'var': return lookup(s,a.name).values[a.name]
      case 'builtin':return {[builtinTag]:a.name}
      case 'yearPrefix':return {[builtinTag]:'yearPrefix'}
      case 'array':{const values=a.items.map(x=>expr(x,s));localArrays.add(values);return values}
      case 'object':{const v=Object.create(null);for(const [k,x] of a.fields){safe(k);const item=expr(x,s);if(item!==undefined)v[k]=item}return size(v)}
      case 'member':return member(expr(a.target,s),expr(a.key,s))
      case 'lambda':return {[lambdaTag]:true,ast:a,scope:s}
      case 'method':return method(expr(a.target,s),a.name,a.args.map(x=>expr(x,s)))
      case 'call':{const f=expr(a.target,s),args=a.args.map(x=>expr(x,s));if(f?.[builtinTag]){if(args.length!==1)throw Error('V5 转换需要一个参数');const v=args[0];if(v!==null&&typeof v==='object')throw Error('V5 转换只支持标量');if(typeof v==='number')integer(v);if(f[builtinTag]==='String')return String(v);if(f[builtinTag]==='Number')return number(v);if(f[builtinTag]==='Boolean')return Boolean(v);throw Error('V5 不支持此调用')}return invoke(f,args)}
      case 'unary':{const v=expr(a.value,s);if(a.name==='!')return !v;if(typeof v!=='number')throw Error('V5 取负需要数值');return integer(-v)}
      case 'conditional':return expr(expr(a.test,s)?a.yes:a.no,s)
      case 'binary':{
        const l=expr(a.left,s);if(a.name==='&&')return l&&expr(a.right,s);if(a.name==='||')return l||expr(a.right,s);const r=expr(a.right,s)
        switch(a.name){case '===':case '!==':if(l!==null&&typeof l==='object'||r!==null&&typeof r==='object')throw Error('V5 表达式等式仅支持标量');if(typeof l==='number')integer(l);if(typeof r==='number')integer(r);return (l===r)===(a.name==='===');case '==':if(r==null)return l==null;throw Error('V5 宽松比较仅支持 null');case '!=':if(r==null)return l!=null;throw Error('V5 宽松比较仅支持 null');case '>':case '>=':case '<':case '<=':if(typeof l!==typeof r||!['number','string'].includes(typeof l))throw Error('V5 关系比较需要同类型数值或文本');return a.name==='>'?l>r:a.name==='>='?l>=r:a.name==='<'?l<r:l<=r;case '+':if(typeof l==='string'||typeof r==='string'){if(l!==null&&typeof l==='object'||r!==null&&typeof r==='object')throw Error('V5 不能拼接对象');if(typeof l==='number')integer(l);if(typeof r==='number')integer(r);return size(String(l)+String(r))}if(typeof l!=='number'||typeof r!=='number')throw Error('V5 算术需要数值');return integer(l+r);case '-':if(typeof l!=='number'||typeof r!=='number')throw Error('V5 算术需要数值');return integer(l-r);case '*':if(typeof l!=='number'||typeof r!=='number')throw Error('V5 算术需要数值');return integer(l*r);case '/':if(typeof l!=='number'||typeof r!=='number')throw Error('V5 算术需要数值');return integer(l/r);case '%':if(typeof l!=='number'||typeof r!=='number')throw Error('V5 算术需要数值');return integer(l%r)}
      }
    }
    throw Error('V5 未知表达式')
  }
  const body = (statements,s,top) => {
    for(const a of statements){tick();try{
      if(a.op==='declare'){s.values[a.name]=expr(a.value,s);if(a.mutable)s.mutable.add(a.name)}
      else if(a.op==='assign')assign(s,a.name,expr(a.value,s))
      else if(a.op==='expr')expr(a.value,s)
      else if(a.op==='return')return {returned:true,value:expr(a.value,s)}
      else if(a.op==='block'){body(a.body,scope(s),top)}
      else if(a.op==='if'){const v=body(expr(a.test,s)?a.yes:a.no,scope(s),top);if(v?.returned)return v}
      else if(a.op==='expect'){if(!top)throw Error('纯函数不能断言');const actual=expr(a.value,s),expected=a.args.length?expr(a.args[0],s):undefined;checks.push({name:a.name,actual:wrap(actual),expected:a.args.length?wrap(expected):null,strictEqual:actual===expected,arrayIncludes:Array.isArray(actual)?actual.includes(expected):null,line:a.line})}
      else if(a.op==='task'){if(!top)throw Error('纯函数不能任务');tasks.push(wrap(expr(a.value,s)))}
      else throw Error('V5 未知语句')
    }catch(e){throw Error((a.line?'第 '+a.line+' 行：':'')+e.message)}}
  }
  try{
    const env=scope(null)
    for(const [k,v] of Object.entries(captured||{}))env.values[k]=v
    if(program.parameter)env.values[program.parameter]=program.kind==='domTask'?collection(root):program.kind==='windowTask'?window:root
    const outcome=body(program.body,env,true)
    returned=!!outcome?.returned;result=outcome?.value
    if(returned&&tasks.length)throw Error('V5 不能同时返回同步值和排队任务')
    return size({checks,tasks,returned,result:wrap(result)})
  }catch(error){return {error:error.message}}
}
