// Fixed interpreter for serialized V5 plans. Never evals source or dispatches a
// property chosen by a spec. DOM reads use explicit native/jQuery operations.
function runV5(program, root, captured, vueRoot=false) {
  let budget = 20000, actions = 0, depth = 0, purity = 0, checks = [], tasks = [], returned = false, result
  const limit = 1024 * 1024
  const tick = () => { if (--budget < 0) throw Error('V5 计划超过 20000 步') }
  // Intermediate arrays may contain real DOM nodes with framework-owned cycles.
  // Count only their placeholder size here; wrap still forbids returning nodes.
  const size = v => { const s = JSON.stringify(v, (_key,x)=>x instanceof Node||vueObjects.has(x)?null:x); if (s && new TextEncoder().encode(s).length > limit) throw Error('V5 结果超过 1 MiB'); return v }
  const array = v => { if (!Array.isArray(v) || v.length > 1000) throw Error('V5 需要最多 1000 项的数组'); return v }
  const iterable = v => v instanceof Set ? array(Array.from(v)) : array(v)
  const collectionTag=Symbol('collection'),builtinTag=Symbol('builtin'),lambdaTag=Symbol('lambda'),localArrays=new WeakSet()
  const collection = nodes => ({ [collectionTag]: true, nodes: array(Array.from(nodes)) })
  const isNode = v => v instanceof Node
  const nodes = v => v?.[collectionTag] === true ? v.nodes : isNode(v) ? [v] : Array.isArray(v) && v.every(isNode) ? array(v) : null
  const safe = key => { if (typeof key!=='string'&&typeof key!=='number')throw Error('字段键需要文本或数字'); if (['__proto__','prototype','constructor'].includes(String(key))) throw Error('V5 禁止此字段'); return key }
  const vueTag=Symbol('vue'), storeTag=Symbol('store'), storageTag=Symbol('storage'),eventTag=Symbol('event'), vueObjects=new WeakSet()
  const vue = x => {if(x&&typeof x==='object')vueObjects.add(x);return x}
  const action = () => {if(purity)throw Error("纯辅助函数和遍历不能执行页面副作用");tick();if(++actions>64)throw Error('V6 副作用超过 64 次')}
  const scope = parent => ({ parent, values: Object.create(null), mutable: new Set() })
  const lookup = (s,n) => { for (;s;s=s.parent) if (Object.prototype.hasOwnProperty.call(s.values,n)) return s; throw Error('V5 未声明变量 '+n) }
  const assign = (s,n,v) => { const owner=lookup(s,n);if(!owner.mutable.has(n))throw Error('V5 只能赋值局部 let');owner.values[n]=v;return v }
  const wrap = v => {
    if (v===undefined) return {defined:false}
    if(isNode(v)||v?.[collectionTag]||vueObjects.has(v))return {defined:true,node:true}
    const missing=[]
    const copy=(x,path)=>{
      if(x===undefined){missing.push(path);return null}
      if(isNode(x)||vueObjects.has(x))throw Error('V5 节点只能用于存在性或标量读取');if(x instanceof Set)throw Error('V6 Set 须先展开为数组')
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
    if (v === window) { if (k==='localStorage')return {[storageTag]:localStorage};if(k==='sessionStorage')return {[storageTag]:sessionStorage}; if (k==='document') return document; if(k==='location')return {pathname:location.pathname,href:location.href,origin:location.origin,search:location.search,hash:location.hash};throw Error('V5 不支持此窗口字段') }
    if (v?.[collectionTag]===true) { if (k==='length')return v.nodes.length; if (/^(0|[1-9]\d*)$/.test(String(k)))return v.nodes[Number(k)];throw Error('V5 不支持集合字段') }
    if(vueObjects.has(v)){
      if(k==='$children')return array(v.$children.map(vue));if(k==='$parent')return vue(v.$parent);
      if(k==='$store')return {[storeTag]:v.$store};if(k==='$options')return {name:v.$options?.name};
      if(['systemTime','loading','disabled','timer','username','loginForm','codeForm'].includes(k))return v[k];
      if(['isEnd','handleSizeChange'].includes(k))return typeof v[k]==='function'?{[builtinTag]:'vueMethod'}:undefined;
      throw Error('V6 不支持此组件字段：'+k)
    }
    if(v?.[storeTag]){if(k==='state')return {form:{backRoute:v[storeTag].state.form.backRoute}};throw Error('V6 仅允许 store.state.form.backRoute')}
    if (isNode(v)) { if(k==='__vue__')return vue(v.__vue__); if(v===document&&k==='body')return document.body;if(['textContent','innerText','innerHTML','outerHTML','value','className'].includes(k))return v[k];throw Error('V5 不支持节点字段') }
    if ((Array.isArray(v)||typeof v==='string') && k==='length')return v.length
    if (v instanceof NodeList) {if(k==='length')return v.length;if (/^(0|[1-9]\d*)$/.test(String(k)))return v[Number(k)];throw Error('NodeList 只支持长度和下标')}
    if (typeof v==='object') return Object.prototype.hasOwnProperty.call(v,k)?v[k]:undefined
    if (typeof v==='string' && /^(0|[1-9]\d*)$/.test(String(k))){const c=v[Number(k)];if(c&&/[\uD800-\uDFFF]/.test(c))throw Error('V5 不支持单独读取代理字符');return c}
    return undefined
  }
  const number = v => {if(typeof v==='string'&&v.trim()!==''&&!/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(v.trim()))throw Error('V5 Number 只支持十进制');return integer(Number(v))}
  const integer = n => {if(!Number.isSafeInteger(n))throw Error('V5 计算结果必须为安全整数');return n}
  const invoke = (fn,args) => {
    tick(); if(++depth>64)throw Error('V6 调用深度超过 64'); if(!fn?.[lambdaTag])throw Error('V5 只能调用已编译纯函数')
    const local=scope(fn.scope)
    fn.ast.params.forEach((n,i)=>local.values[n]=i<args.length?args[i]:fn.ast.defaults?.[n])
    purity++;try{const value=body(fn.ast.body,local,false);return value?.returned?value.value:undefined}finally{depth--;purity--}
  }
  const method = (v,n,args) => {
    const ns=nodes(v)
    if(v===window&&n==='__rsaEncrypt'){
      if(args.length!==1||typeof args[0]!=='string'||typeof window.__rsaEncrypt!=='function')throw Error('V6 缺少应用提供的 __rsaEncrypt(text)');
      action();size(args[0]);const output=window.__rsaEncrypt(args[0]);if(typeof output!=='string')throw Error('应用加密钩子必须返回文本');return size(output)
    }
    if(v?.[storageTag]){
      const store=v[storageTag];if(args.some(a=>typeof a!=='string'))throw Error('V6 存储键和值需要文本');
      if(n==='getItem')return size(store.getItem(args[0]));action();
      if(n==='setItem'){size(args[1]);store.setItem(args[0],args[1]);return undefined}
      if(n==='removeItem'){store.removeItem(args[0]);return undefined}if(n==='clear'){store.clear();return undefined}throw Error('V6 不支持存储方法')
    }
    if(vueObjects.has(v)&&n==='handleSizeChange'){if(args.length!==1||!Number.isSafeInteger(args[0])||args[0]<1||args[0]>1000||typeof v.handleSizeChange!=='function')throw Error('V6 无效的 handleSizeChange');action();v.handleSizeChange(args[0]);return undefined}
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
      if(v[builtinTag]==='JSON'&&n==='parse'){if(args.length!==1||typeof args[0]!=='string')throw Error('JSON.parse 需要文本');size(args[0]);return size(JSON.parse(args[0]))}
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
      if(n==='click'){if(!(v instanceof HTMLElement))throw Error('V6 点击需要 HTMLElement');action();v.click();return undefined}
      if(n==='dispatchEvent'){if(!(v instanceof HTMLInputElement)||!args[0]?.[eventTag])throw Error('V6 事件需要输入节点和受限 Event');action();v.dispatchEvent(new Event(args[0][eventTag],{bubbles:true}));return undefined}
      if(typeof args[0]!=='string')throw Error('V5 DOM 查询需要文本参数')
      if(n==='querySelector')return v.querySelector(args[0])
      if(n==='querySelectorAll')return v.querySelectorAll(args[0])
      if(n==='getAttribute')return v.getAttribute(args[0])
      throw Error('V5 不支持节点调用')
    }
    if(v instanceof NodeList && n==='forEach'){
      if(v.length>1000)throw Error('V6 节点遍历超过 1000 项')
      if(args.length!==1)throw Error('NodeList.forEach 只接受已编译回调')
      for(let i=0;i<v.length;i++)invoke(args[0],[v[i],i,v])
      return undefined
    }
    if(v instanceof Set){if(n==='add'){action();if(v.size>=64&&!v.has(args[0]))throw Error('V6 Set 超过 64 项');v.add(args[0]);return v}throw Error('V6 不支持 Set 方法')}
    if(Array.isArray(v)||v?.[collectionTag]){
      const a=array(v?.[collectionTag]?v.nodes:v)
      if(n==='each'||n==='forEach'){for(let i=0,length=a.length;i<length;i++){const result=invoke(args[0],n==='each'?[i,a[i]]:[a[i],i]);if(n==='each'&&result===false)break}return n==='each'?v:undefined}
      if(n==='map')return size(a.map((x,i)=>invoke(args[0],[x,i])))
      if(n==='filter')return a.filter((x,i)=>args[0]?.[builtinTag]==='Boolean'?!!x:invoke(args[0],[x,i]))
      if(n==='find')return a.find((x,i)=>invoke(args[0],[x,i]))
      if(n==='findIndex')return a.findIndex((x,i)=>invoke(args[0],[x,i]))
      if(n==='some')return a.some((x,i)=>invoke(args[0],[x,i]))
      if(n==='every')return a.every((x,i)=>invoke(args[0],[x,i]))
      if(n==='includes')return a.includes(args[0])
      if(n==='indexOf')return a.indexOf(args[0])
      if(n==='join')return size(a.join(args[0]))
      if(n==='slice')return a.slice(...args)
      if(n==='sort'){if(!localArrays.has(v)||!a.every(x=>typeof x==='string'))throw Error('V6 sort 仅支持局部文本数组');return a.sort()}
      if(n==='shift'){if(!localArrays.has(v))throw Error('V6 只能 shift 局部数组');return a.shift()}
      if(n==='push'){if(!localArrays.has(v))throw Error('V5 只能修改本回调创建的局部数组');if(a.length+args.length>1000)throw Error('V5 数组超过 1000 项');a.push(...args);size(a);return a.length}
    }
    if(typeof v==='string'){
      if(n==='startsWith'){if(typeof args[0]!=='string')throw Error('startsWith 需要文本');return v.startsWith(args[0])}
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
      case 'document':return document
      case 'event':return {[eventTag]:a.name}
      case 'typeof':{const v=expr(a.value,s);return v?.[builtinTag]==='vueMethod'?'function':typeof v}
      case 'lit': return JSON.parse(JSON.stringify(a.value))
      case 'undefined': return undefined
      case 'var': return lookup(s,a.name).values[a.name]
      case 'builtin':return {[builtinTag]:a.name}
      case 'yearPrefix':return {[builtinTag]:'yearPrefix'}
      case 'array':{const values=a.items.flatMap(x=>x.op==='spread'?iterable(expr(x.value,s)):[expr(x,s)]);array(values);localArrays.add(values);return values}
      case 'object':{const v=Object.create(null);for(const [k,x] of a.fields){safe(k);const item=expr(x,s);if(item!==undefined)v[k]=item}return size(v)}
      case 'member':return member(expr(a.target,s),expr(a.key,s))
      case 'lambda':return {[lambdaTag]:true,ast:a,scope:s}
      case 'method':return method(expr(a.target,s),a.name,a.args.flatMap(x=>x.op==='spread'?array(expr(x.value,s)): [expr(x,s)]))
      case 'call':{const f=expr(a.target,s),args=a.args.flatMap(x=>x.op==='spread'?array(expr(x.value,s)): [expr(x,s)]);if(f?.[builtinTag]){if(f[builtinTag]==='parseInt'){if(args.length!==2||args[1]!==10||typeof args[0]!=='string')throw Error('parseInt 只支持文本和十进制');return integer(parseInt(args[0],10))}if(args.length!==1)throw Error('V5 转换需要一个参数');const v=args[0];if(v!==null&&typeof v==='object')throw Error('V5 转换只支持标量');if(typeof v==='number')integer(v);if(f[builtinTag]==='String')return String(v);if(f[builtinTag]==='Number')return number(v);if(f[builtinTag]==='Boolean')return Boolean(v);throw Error('V5 不支持此调用')}return invoke(f,args)}
      case 'unary':{const v=expr(a.value,s);if(a.name==='!')return !v;if(typeof v!=='number')throw Error('V5 取负需要数值');return integer(-v)}
      case 'conditional':return expr(expr(a.test,s)?a.yes:a.no,s)
      case 'binary':{
        const l=expr(a.left,s);if(a.name==='&&')return l&&expr(a.right,s);if(a.name==='||')return l||expr(a.right,s);const r=expr(a.right,s)
        switch(a.name){case '===':case '!==':if((l!==null&&typeof l==='object'||r!==null&&typeof r==='object')&&l!=null&&r!=null)throw Error('V5 表达式等式仅支持标量或空值存在性比较');if(typeof l==='number')integer(l);if(typeof r==='number')integer(r);return (l===r)===(a.name==='===');case '==':if(r==null)return l==null;throw Error('V5 宽松比较仅支持 null');case '!=':if(r==null)return l!=null;throw Error('V5 宽松比较仅支持 null');case '>':case '>=':case '<':case '<=':if(typeof l!==typeof r||!['number','string'].includes(typeof l))throw Error('V5 关系比较需要同类型数值或文本');return a.name==='>'?l>r:a.name==='>='?l>=r:a.name==='<'?l<r:l<=r;case '+':if(typeof l==='string'||typeof r==='string'){if(l!==null&&typeof l==='object'||r!==null&&typeof r==='object')throw Error('V5 不能拼接对象');if(typeof l==='number')integer(l);if(typeof r==='number')integer(r);return size(String(l)+String(r))}if(typeof l!=='number'||typeof r!=='number')throw Error('V5 算术需要数值');return integer(l+r);case '-':if(typeof l!=='number'||typeof r!=='number')throw Error('V5 算术需要数值');return integer(l-r);case '*':if(typeof l!=='number'||typeof r!=='number')throw Error('V5 算术需要数值');return integer(l*r);case '/':if(typeof l!=='number'||typeof r!=='number')throw Error('V5 算术需要数值');return integer(l/r);case '%':if(typeof l!=='number'||typeof r!=='number')throw Error('V5 算术需要数值');return integer(l%r)}
      }
    }
    throw Error('V5 未知表达式')
  }
  const passes=(c,a,e)=>{
    switch(c.name){
      case 'eq':case 'equal':return a===e;case 'not.eq':case 'not.equal':return a!==e;
      case 'be.null':return a===null;case 'not.be.null':return a!==null;case 'be.undefined':return a===undefined;case 'not.be.undefined':return a!==undefined;
      case 'exist':return a!=null;case 'not.exist':return a==null;case 'be.true':return a===true;case 'be.false':return a===false;
      case 'include':case 'contain':return (typeof a==='string'||Array.isArray(a))&&a.includes(e);case 'not.include':case 'not.contain':return (typeof a==='string'||Array.isArray(a))&&!a.includes(e);
      case 'have.length':return a!=null&&a.length===e;case 'have.length.above':return a!=null&&a.length>e;
      case 'be.gt':case 'be.greaterThan':return typeof a==='number'&&typeof e==='number'&&a>e;case 'be.gte':return typeof a==='number'&&typeof e==='number'&&a>=e;case 'be.lt':case 'be.lessThan':return typeof a==='number'&&typeof e==='number'&&a<e;case 'be.lte':return typeof a==='number'&&typeof e==='number'&&a<=e;
      case 'deep.equal':{if(c.actual.node||c.expected?.node)return false;const same=(x,y)=>{tick();if(x===y)return true;if(!x||!y||typeof x!=='object'||typeof y!=='object'||Array.isArray(x)!==Array.isArray(y))return false;const k=Object.keys(x);return k.length===Object.keys(y).length&&k.every(k=>Object.prototype.hasOwnProperty.call(y,k)&&same(x[k],y[k]))};return same(a,e)}
      case 'have.members':if(!Array.isArray(a)||!Array.isArray(e)||a.length!==e.length||[...a,...e].some(x=>x===undefined||(x!==null&&typeof x==='object')))return false;{const left=e.slice();return a.every(x=>{tick();const i=left.findIndex(y=>y===x);if(i<0)return false;left.splice(i,1);return true})}
      case 'have.property':return a!=null&&typeof a==='object'&&!Array.isArray(a)&&!isNode(a)&&!vueObjects.has(a)&&Object.prototype.hasOwnProperty.call(a,e);
      default:throw Error('V6 缺少断言守卫 '+c.name)
    }
  }
  const body = (statements,s,top) => {
    for(const a of statements){tick();try{
      if(a.op==='declare'){s.values[a.name]=expr(a.value,s);if(a.mutable)s.mutable.add(a.name)}
      else if(a.op==='assign')assign(s,a.name,expr(a.value,s))
      else if(a.op==='write'){
        const target=expr(a.target,s),key=expr(a.key,s),value=expr(a.value,s);action();
        if(key==='value'&&target instanceof HTMLInputElement&&typeof value==='string'){size(value);target.value=value}
        else if(key==='timer'&&vueObjects.has(target)&&Number.isSafeInteger(value)&&value>=0&&value<=300000)target.timer=value;
        else throw Error('V6 仅允许输入节点 value 或组件 timer 写入')
      }
      else if(a.op==='while'){let loops=0;while(expr(a.test,s)){tick();if(++loops>1000)throw Error('V6 while 超过 1000 次');const v=body(a.body,scope(s),top);if(v?.returned)return v}}
      else if(a.op==='expr')expr(a.value,s)
      else if(a.op==='return')return {returned:true,value:expr(a.value,s)}
      else if(a.op==='block'){const v=body(a.body,scope(s),top);if(v?.returned)return v}
      else if(a.op==='if'){const v=body(expr(a.test,s)?a.yes:a.no,scope(s),top);if(v?.returned)return v}
      else if(a.op==='expect'){if(!top)throw Error('纯函数不能断言');const actual=expr(a.value,s);const message=a.message?expr(a.message,s):null;if(message!==null&&typeof message!=='string')throw Error('expect 消息需要文本');const expected=a.args.length?expr(a.args[0],s):undefined;checks.push({name:a.name,actual:wrap(actual),expected:a.args.length?wrap(expected):null,strictEqual:actual===expected,arrayIncludes:Array.isArray(actual)?actual.includes(expected):null,line:a.line,message});checks[checks.length-1].passed=passes(checks[checks.length-1],actual,expected);if(!checks[checks.length-1].passed)throw {failed:true}}
      else if(a.op==='task'||a.op==='cookie'){if(!top)throw Error('纯函数不能排队命令');const value=expr(a.value,s);if(a.op==='cookie'&&typeof value!=='string')throw Error('Cookie 值需要文本');tasks.push(wrap(value))}
      else throw Error('V5 未知语句')
    }catch(e){if(e.failed)throw e;throw Error((a.line?'第 '+a.line+' 行：':'')+e.message)}}
  }
  try{
    const env=scope(null)
    for(const [k,v] of Object.entries(captured||{})){env.values[k]=program.bindings?.some(b=>b.name===k&&b.set)?new Set(v):v;if(Array.isArray(v)&&program.bindings?.some(b=>b.name===k&&b.writable))localArrays.add(v)}
    if(program.parameter)env.values[program.parameter]=program.kind==='domTask'?collection(root):program.kind==='windowTask'?window:vueRoot?vue(root):root
    const outcome=body(program.body,env,true)
    returned=!!outcome?.returned;result=outcome?.value
    if(returned&&tasks.length)throw Error('V5 不能同时返回同步值和排队任务')
    let reference=null
    if(returned&&vueObjects.has(result)){
      const refs=window.__tttV6References||(window.__tttV6References={key:Date.now()+':'+Math.random(),values:[]});if(refs.values.length>=64)throw Error('V6 组件引用超过 64 项');reference={key:refs.key,id:refs.values.push(result)-1}
    }
    const updates=Object.create(null);for(const b of program.bindings||[]){if(b.writable)updates[b.name]=b.set?Array.from(env.values[b.name]):env.values[b.name]}
    return size({checks,tasks,returned,reference,updates,result:reference?{defined:true}:wrap(result)})
  }catch(error){if(error.failed)return {checks,tasks,returned:false,result:{defined:false}};return {error:error.message}}
}
