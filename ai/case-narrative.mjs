// Translate parser evidence without executing source or inventing business expectations.
const quote = value => `「${value}」`
function locator(value) {
  if (value?.startsWith('@')) return `别名${quote(value.slice(1))}对应的对象`
  const placeholder=value?.match(/\[placeholder=["']([^"']+)["']\]/)?.[1]
  if(placeholder)return `占位提示为${quote(placeholder)}的输入框`
  const aria=value?.match(/\[aria-label=["']([^"']+)["']\]/)?.[1]
  if(aria)return `${quote(aria)}元素`
  if(/^h[1-6]$/.test(value))return `${value[1]} 级标题`
  return `元素（定位：${value || '未记录'}）`
}
function assertion(subject, args) {
  let [kind,...values]=args
  const negative=kind?.startsWith('not.')
  if(negative)kind=kind.slice(4)
  const value=quote(values[0] ?? '')
  const rules={exist:'存在', 'be.visible':'可见', 'be.hidden':'隐藏', 'be.disabled':'处于禁用状态', 'be.enabled':'处于可用状态', 'be.checked':'已选中', 'be.empty':'为空', 'be.null':'为 null', 'be.undefined':'为 undefined',
    'have.text':`文本等于${value}`, 'have.value':`输入值等于${value}`, 'have.length':`数量或长度等于${value}`, 'have.class':`包含样式类${value}`,
    eq:`等于${value}`, equal:`等于${value}`, contain:`包含${value}`, include:`包含${value}`, match:`匹配正则${value}`,
    'be.greaterThan':`大于${value}`, 'be.lessThan':`小于${value}`, 'have.length.greaterThan':`数量大于${value}`, 'have.length.lessThan':`数量小于${value}`}
  if(kind==='have.attr' || kind==='have.property') {
    const noun=kind==='have.attr'?'属性':'字段'
    const predicate=`具有${noun}${value}${values.length>1?`且${noun}值等于${quote(values[1])}`:''}`
    return `${subject}${negative?`应不满足以下条件：${predicate}`:`应${predicate}`}`
  }
  const rule=rules[kind]
  return rule ? `${subject}${negative?'不满足：':'应'}${rule}` : `核验${subject}的断言${quote(args.join('，'))}（含义待确认）`
}
function describe(raw, state) {
  const match=raw.match(/^(\w+)\s*(.*)$/s)
  if(!match)return {text:`按规格执行${quote(raw)}（业务含义待确认）`}
  const [,method,tail]=match
  const options=tail.match(/ \{(?:force|timeout):.*\}$/)?.[0] || ''
  const body=options?tail.slice(0,-options.length):tail
  let args
  try {args=body.trim()?JSON.parse(`[${body}]`):[]} catch {args=null}
  const suffix=options?`（执行选项：${options.trim()}）`:''
  if(!args)return {text:`执行${quote(method)}中已记录的回调；详细动作及断言见原始依据，需人工核对`,uncertain:true}
  const a=args[0], b=args[1], subject=state.subject || '当前对象'
  const query=(text,next)=>{state.subject=next;return {text:text+suffix}}
  if(method==='get')return query(`定位${locator(a)}`,locator(a))
  if(method==='contains')return query(`在${state.subject || '页面'}中查找${b?`${locator(a)}内文本包含${quote(b)}`:`文本包含${quote(a)}的元素`}`,`文本包含${quote(b || a)}的元素`)
  if(method==='find')return query(`在${subject}内定位${locator(a)}`,`${subject}内的${locator(a)}`)
  if(method==='location')return query(`读取当前页面的${a==='pathname'?'路径':quote(a || '地址信息')}`,`当前页面${a==='pathname'?'路径':quote(a || '地址信息')}`)
  if(method==='url')return query('读取当前页面地址','当前页面地址')
  if(method==='title')return query('读取页面标题','页面标题')
  if(['should','and'].includes(method)) {
    const text=assertion(subject,args)+suffix
    if(a==='have.attr' && args.length===2)state.subject=`${subject}的属性${quote(b)}`
    if(a==='have.property' && args.length===2)state.subject=`${subject}的字段${quote(b)}`
    return {text,expected:true}
  }
  if(method==='visit')return query(`打开页面${quote(a)}`,'当前页面')
  if(method==='its')return query(`读取${subject}的字段${quote(a)}`,`${subject}的字段${quote(a)}`)
  if(method==='invoke' && ['text','val','attr'].includes(a)) {
    if(a==='val'&&args.length>1)return {text:`将${subject}的值设置为${quote(b)}${suffix}`}
    return query(`读取${subject}的${{text:'文本',val:'输入值',attr:`属性${quote(b)}`}[a]}`,`${subject}的${{text:'文本',val:'输入值',attr:`属性${quote(b)}`}[a]}`)
  }
  if(['first','last','eq'].includes(method))return query(`从${subject}中选择${method==='first'?'第一个':method==='last'?'最后一个':`索引为 ${a} 的`}元素`,`${subject}中的${method==='eq'?`索引 ${a}`:method==='first'?'首个':'末个'}元素`)
  const actions={click:`点击${subject}`,type:`在${subject}中输入${quote(a)}`,clear:`清空${subject}的内容`,check:`选中${subject}`,uncheck:`取消选中${subject}`,select:`在${subject}中选择${quote(a)}`,focus:`聚焦${subject}`,blur:`使${subject}失去焦点`,submit:`提交${subject}`,trigger:`在${subject}上触发${quote(a)}事件`,reload:'重新加载页面',go:`切换浏览器历史记录${quote(a)}`,clearCookies:'清理可访问的 Cookie',clearLocalStorage:`清理本地存储${a?quote(a):''}`,clearSessionStorage:`清理会话存储${a?quote(a):''}`,screenshot:`保存截图${a?quote(a):''}`,log:`记录日志${quote(a)}`}
  if(actions[method])return {text:actions[method]+suffix}
  if(method==='wait')return query(String(a).startsWith('@')?`等待请求别名${quote(a.slice(1))}完成`:`等待 ${a} 毫秒`,String(a).startsWith('@')?`请求${quote(a.slice(1))}的响应`:subject)
  if(method==='intercept')return {text:`${args.length>2?'模拟':'监听'}网络请求：${args.map(quote).join('，')}${suffix}`}
  if(method==='as')return {text:`将${subject}登记为别名${quote(a)}${suffix}`}
  if(method==='task')return {text:`执行项目任务${quote(a)}；任务细节见项目实现${suffix}`}
  if(method==='on')return {text:`按原规格设置事件处理${quote(a)}；不代表业务验证通过`}
  return {text:`执行脚本操作${quote(raw)}（业务含义待确认）`}
}

export function caseNarrative(test) {
  const before=[],steps=[],expected=[],cleanup=[],evidence=[],sequence=[]
  for(const phase of test.phases) {
    const groups=phase.chains?.length?phase.chains:[phase.steps]
    for(const [index,chain] of groups.entries()) {
      const state={subject:''}
      for(const raw of chain) {
        const result=describe(raw,state)
        sequence.push({phase:phase.name,text:result.text,kind:result.expected?'assertion':'action',raw})
        evidence.push(`[${phase.name} · 执行链 ${index+1}] ${raw}`)
        const target=['before','beforeEach'].includes(phase.name)?before:['after','afterEach'].includes(phase.name)?cleanup:steps
        if(result.expected)expected.push((['before','beforeEach'].includes(phase.name)?'[前置核验] ':['after','afterEach'].includes(phase.name)?'[清理核验] ':'')+result.text)
        else {
          target.push(result.text)
          if(result.uncertain)expected.push('回调可能包含终态断言，自动说明未能解读；需对照原始依据人工核验。')
        }
      }
    }
  }
  return {description:`验证${test.title}。以下操作与预期均从当前规格提取。`,before:before.length?before:['无显式前置操作'],steps:steps.length?steps:['无独立操作步骤，按规格核验当前对象'],expected:expected.length?expected:['没有显式断言；预期结果待补充，不能据此确认业务结果。'],cleanup,evidence,sequence}
}
