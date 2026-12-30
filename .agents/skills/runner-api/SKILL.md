---
name: runner-api
description: 查询 ttt Rust 运行器可执行的静态命令、参数、断言对象和浏览器限制，判断测试点能否自动化。
---

# 项目 API 规范

`cy.fixture('data/users')` 读取当前项目 `cypress/fixtures/` 中的静态文件。只支持 UTF-8、最多 1 MiB，省略后缀按 json、txt、csv、html、xml 查找。JSON 按类型返回，其他为字符串。使用 `its`、`as`、`should` 或只读 `then` 核验，不能把别名当成 JavaScript 变量。没有文件路径证据时不要编造夹具。

访问页面后再核验、读写或清理目标源的存储。`clearLocalStorage(key?)` 只清当前源 localStorage；无源的 `about:blank` 上清理不会报错，也不会提前进入或清除目标站点。`getLocalStorage`、`getSessionStorage`、`setLocalStorage`、`setSessionStorage`、`clearSessionStorage(key?)` 是 ttt 扩展，读取为字符串快照，缺失是 null。`getCookies()` 返回 name/value 数组，`clearCookie(name)` 清指定项。WebView 仅支持 JS 可见、可写的根路径 Cookie，不推断 HttpOnly 或跨域状态。

`testIsolation` 和 `retries` 属于项目静态配置，不是 `cy` 命令。每次尝试都重建别名和路由；需要重试的前置放在 `beforeEach`，不要依赖上一条用例。

普通别名 `.as('name')` 保留当前对象，`cy.get('@name')` 可在本例多次读取。DOM 和页面属性按查询重新求值，不重放动作；`cy.wrap` 的静态值与 `cy.wait` 已取得的响应是快照。拦截别名只用于等待和命中统计，不能与普通别名重名。`cy.wrap` 可用静态对象、数组、字符串、整数、布尔值、null 和已声明的静态 const，`its('rows.0.id')` 用点分路径。

`then`、`should`、`and` 支持单参数箭头断言块，例如 `.then(r => { const row = r.response.body.rows[0]; expect(r.response.statusCode).to.eq(200); expect(row.id).to.eq(42) })`。局部 `const` 只能来自参数或前面已声明的只读路径，必须用于断言，不能遮蔽或读取运行时值作为期望。元素集合可用 `.find('静态 CSS')`、`.first()`、`.length` 和 `.text()`；`text()` 按集合拼接原始文本，空集合为空字符串。`then` 只取一次，`should` 和 `and` 按同一次观测整组重试。每块最多一种元素属性名。不能返回、修改对象、使用分支或再调用 `cy`。

静态 URL 可用模板插值，例如 `` const key = encodeURIComponent('首页 /'); cy.visit(`/?q=${key}`) ``。编码仅接受静态字符串、安全整数、布尔值、null 或相应常量；未定义插值不执行。

`from` 中 `|` 表示任选一种前置对象。网络监听用两参 `intercept(method, url)`，三参才模拟。`wait('@别名')` 一次只取一条已完成记录，超时可传 `{timeout: 毫秒}`；`get('@别名.all')` 统计本例发起数，含未完成请求。`its('response.statusCode')` 用整数，`its('request.body.rows.0.id')` 等路径保留 JSON 类型，`be.undefined` 判断字段缺失，`be.null` 判断显式 null。`networkBody` 的 `have.property` 只查当前对象的键，可再传标量期望；`have.length` 只查数组。只使用页面 fetch/XHR 的可读文本或 JSON；每个体最多 1 MiB。

以宿主注入的 `runnerApi` 为准；独立使用时读 [api.json](references/api.json)。这是 Rust 运行器和生成草案的支持范围，不从 Cypress 文档、历史脚本或配置包推断更多支持。桌面的「官方 Cypress」入口执行磁盘上的原始规格、配置和插件，供已有原生 Cypress 项目使用；这个入口不会扩大生成草案的 API 范围，也不支持 ttt 扩展命令。

仅审阅已有磁盘规格时，可标注「需 Rust + Node」：用户需在桌面显式选择可信项目，不支持会话覆盖。首次调用任务才加载项目配置，`e2e.setupNodeEvents` 只注册 `task`。支持 `cy.task('名称'[, 静态 JSON[, {timeout: 毫秒}]])`，结果为 JSON，可接 `its` 和断言；无返回内容须返回 `null`。`then` 可按顺序排入多条任务，参数可为静态前缀拼接 `window` 参数的 `location.pathname/href/search/hash/origin` 或 `getCookie` 参数的 `(c !== null)`。

已有脚本的 `then` 会先准备动态参数并核验所有同步 `expect`，通过后按源码顺序执行嵌套的 `cy` 命令，再继续外层链。末条 `cy` 命令可显式 `return`，不能同时返回同步值。支持 `cy.location('pathname').then(p=>cy.task('log','路径='+p))` 和 `cy.task('read').then(v=>{cy.task('save',v.items);return cy.task('check',v.active)})` 等 JSON 路径传值。每块最多 64 条展开命令、嵌套最多 6 层。每个任务独立应用 timeout，失败或停止后取消余下命令。`should` / `and` 不可排队或点击。

该模式还支持 `intercept` 第三参为单参数箭头函数，调用 `req.reply({body, statusCode?, delay?})`。每个条件可按单个 `req.query.key` 或 `String(req.query.key)`（可取局部别名）与静态字符串做 `===`、`!==` 比较。按顺序匹配带花括号的 `if/else if/else` 或提前 `return` 加默认响应。局部三元选择如 `const rows=page==='1'?data:[]` 后须紧跟响应，可引用 `rows` 和 `rows.length`。支持静态对象工厂及 `Array.from({length:3},(_,i)=>Row(i+1,'k'+i))`，长度上限 1000，展开结果上限 1 MiB。不能按请求参数动态计算长度。

每条路由在响应前可更新多个独立局部变量，每个变量只绑定一次，允许按上述条件筛选更新；`.all` 仍统计全部命中。仅更新计数或采集、没有 `reply` 的回调只监听，不提供模拟响应。例如 `()=>{n++}` 保留真实请求。直接 `cy.task('log','次数='+n)` 在排队时读到初值，不能作为实际命中证据。

- 计数或标志：`let n=0` 配 `n++`/`n+=1` 或 `let seen=false` 配 `seen=true`。用 `cy.then(()=>{expect(n).to.eq(1)})` 读取一次，也可在同一块用 `cy.task('log','次数='+n)`，或在 `window().then` 中继续拼接静态文本和一个 location 字段。
- 请求采集：`let q=null` 配 `q=req.query` 或 `q=req.body`；`const seen=[]` 配 `seen.push(req.query)` 或 `seen.push(req.body)`。按发起顺序保留，`wait` 不消费采集结果；历史最多 64 条、合计 1 MiB。请求体限可同步读取的文本或 JSON。`cy.then` 可检查同一变量的字段与固定下标，例如 `expect(seen[0].page).to.eq('1')`；允许同根短路 `q && q.name`，任务可拼接 `JSON.stringify(q)` 或该变量的字段。未命中时直接取 `q.name` 会失败，不能据此断言字段缺失。

磁盘规格的元素 `then` 支持只读局部集合、`.length`、`.text()`，文本可追加 `.trim()` 或 `.replace(/\s+/g,' ').trim()`。支持 `m.length > 0 && m.css('display') !== 'none'`，仅检查首个匹配项的 display，不等于 `:visible`。可用单参数函数封装只读集合查询、局部 `const` 和一次 `return`，不可嵌套调用或写入。一次任务可拼接静态文字、数量、布尔结果和文本，例如 `cy.task('log','行数='+rows.length+' 摘要='+JSON.stringify(t.slice(0,80)))`，最多 64 段。截取只用于任务，`expect(t)` 检查同次读取的完整文本。在带任务的元素回调里还可用 `be.lte` / `be.gte` 比较集合数量、`have.length.above` 比较文本的 UTF-16 长度，均需一个整数。

元素 `then` 可读 `.eq(i)`、`.last()`、`.filter('CSS')`、`.attr('属性')`、`.html()`、`.val()`、`.hasClass('类名')`、`.css('display')`。支持受限的 `each` 收集非空文本、按行遍历原生 `querySelectorAll` 并按类名追加后缀，字符串数组用 `deep.equal` 检查顺序或 `have.members` 忽略顺序并保留重复次数。任务可同时记录多路采集，`history.map(q=>String(q && q.type))` 可用于成员断言。

支持 `const b=Array.from(c[0].querySelectorAll('button')).find(x=>(x.textContent||'').trim()==='搜索'); if(b)b.click()` 和 `if(pages.length>=2)pages[1].click()`。原生点击必须在回调末尾，同一目标最多 8 次显式调用。点击前仅允许核验同一节点存在（`find` 对应 `not.be.undefined`，`querySelector` 对应 `not.be.null`）。缺少目标且没有存在性断言时仅跳过分支。报告区分未命中、禁用和调用次数，业务结果仍需后续断言。这些能力只用于审阅磁盘脚本，不用于生成草案。

磁盘规格的 `cy.window().then(w=>{...})` 支持 `const t=w.document.body.innerText.trim()`（或 `document.body.innerText.trim()`，均指被测页）、`const v=w.localStorage.getItem('静态键')` 或 `const n=w.document.querySelectorAll('静态 CSS').length`。多个任务可共享同次页面读取，断言只能引用已读取的来源。任务参数可拼接正文长度（location 后追加静态前缀与 `t.length`）、存在性 `(v !== null)` 或元素数量 `n`。窗口任务也可拼接两个 location 字段（如 pathname 与 hash）。同步断言失败不调任务。不要在生成草案中使用回调式拦截、`task` 或 `window`，次数断言使用 `get('@别名.all')`。

V5 增加磁盘规格的只读节点数组。`Array.from(w.document.querySelectorAll('静态 CSS'))` 和 `Array.from(c[0].querySelectorAll('静态 CSS'))` 最多 1000 项，超限报错，不截断。原生 NodeList 可读数量和固定下标，必须经 `Array.from` 才可调用数组方法。`find` / `filter` / `some` / `every` 的单参数谓词仅比较节点 `textContent` 与静态字符串，支持 `===` 或 `.includes('文字')`；文本可为 `(n.textContent || '')`、`.trim()` 或 `.replace(/\s+/g,' ').trim()`。`find` 取首项，未命中是 undefined，`filter` 保留原顺序，`some` / `every` 返回布尔值。空数组 `some` 为 false，`every` 为 true。`map(n=>(n.textContent||'').trim())` 得到字符串数组，保留空值和重复项；不支持任意谓词、对象投影或副作用。

字符串数组可读 `.length`、固定下标和 `.includes('完整成员')`，用 `deep.equal` 或 `have.members` 核验；`map(t=>t.slice(0,N))` 可截取任务日志，原数组仍可断言全文。逐项 `each((i,n)=>cells.push((n.textContent||'').replace(/\s+/g,' ').trim()))` 也保留每项。`have.members` 忽略顺序但保留重复次数。不要把数组成员判断与字符串子串判断混淆。

窗口文档可读 `querySelector`、`querySelectorAll` 和 `body.innerHTML`，均指被测页。支持 `const active=card ? !!card.querySelector('button.is-disabled') : false`，条件必须引用同一已声明节点，缺失回退必须为 false。直接读取不存在节点的子项仍会失败。`expect(a).to.eq(b)` / `.not.eq(b)` 可比较本次元素或文档 `then` 内已声明的同类型数量、布尔值或文本，两边共用一次页面观测。不能比较任意对象、节点或跨回调变量。元素日志与这些断言可混用；复杂文档集合与 location、storage 或网络采集需分成独立的 `then`，旧的直接选择器数量与 location 日志仍可共享快照。

磁盘脚本可将单独的 `cy.window().then(w=>{w.localStorage.setItem('静态键','静态文本')})` 转为现有存储步骤。仅允许这条完整语句，不支持动态写入值、混合副作用或任意存储回调。静态 `intercept` 响应对象的直接 undefined 字段按 JSON 序列化省略，显式 null 保留；task、wrap、响应数组仍不可含 undefined。

Rust + Node 在 visit 前监听页面未捕获脚本异常，异常会使当前用例失败并停止后续任务，报告只保留异常类型。Chrome 对 `Script error.` 还可从调试协议补充异常类型。未处理的 Promise 拒绝和资源加载事件不由此监听器判失败，仍须断言最终业务状态。运行时 `expect` 报告包含原始源码行和同组断言序号；定位后的源码版本必须与该轮报告一致。以上磁盘扩展不改变生成草案的 `runnerApi` 支持范围。

V5 第二批增加请求采集数组的只读计算。`cy.then(()=>{...})` 可将同一已绑定的请求历史依次 `filter`、`map`、读固定下标或 `list[list.length - 1]`。`filter(r=>r.kind==='A')` / `!==` 仅比较参数本身或其静态字段与字符串、安全整数、布尔值或 null；`r.field != null` 同时排除缺失和 null，不等同于 `!== null`。禁止动态谓词、函数调用和副作用。最多 64 步读取，数组最多 64 项，结果最多 1 MiB。不同数组的长度不能作为末项下标；空数组末项是 undefined，继续读字段会失败。

请求 `map` 可返回自身参数、静态字段、`String(r.field)`、`String(r && r.field)`，或带最多 32 个唯一字段的静态对象，例如 `seen.map(r=>({id:r.id,kind:String(r.kind)}))`；仅支持表达式箭头回调。字段缺失在对象结果中省略；映射数组中的 undefined 在 JSON 日志中序列化为 null，按下标断言仍是 undefined。后续筛选和再次 String 转换也保留这种区别。字符串、整数、布尔值和 null 使用实际类型比较，不能只比较日志文本。

对象数组用 `deep.equal` 按顺序比较；`have.members` 仅允许标量数组，忽略顺序并保留重复次数。数组 `include/contain` 比较完整成员，不查对象字段或文本子串。`const selected=seen.filter(...).map(...)`、日志和同步断言共享回调开始时的同一请求快照，嵌套命令触发的新请求不会改变本块已准备值，后续独立 `then` 才能读取新历史。所有同步断言通过后才执行排队任务。上述读取仍只用于磁盘规格，生成草案使用静态公共 API。

V5 第三批支持在请求开始时投影采集对象：`seen.push({name:req.query.name,id:req.body.row.id,current:String(req.query.current)})`，也可用 `let q=null` 配 `q={...}` 保存最新对象。一个对象可同时读取同一请求的 query 和 body，字段最多 32 个且唯一，点分路径最多 32 段。缺失的末级字段在采集对象中省略，显式 null、false、0 和空串保留；缺失或为 null 的中间路径会使读取失败，不当作末级 undefined。最新对象整体替换，不合并上一次的字段。

`seen.push(String(req.query.current))` 可采集字符串历史；String 只接受字符串、安全整数、布尔值、null 或缺失的末级字段，后者得到文字 `undefined`。数组、对象、非整数数值和不安全整数不转换；JSON 的 1.0、1e3 和 -0.0 分别转换为文字 1、1000 和 0。直接采集原始字段须放在对象内，尚不支持 `seen.push(req.query.field)`，也不支持采集中的 `||`、算术、动态键、任意调用或参数别名。条件采集仍只过滤变量更新，`.all` 统计全部命中；不含 reply 的投影回调仍是监听，不产生模拟响应。每个变量只绑定一次，历史仍限 64 条、合计 1 MiB，重复投影同一大字段也计入结果大小。原始请求历史数组也可直接用 deep.equal 比较，have.members 仍仅支持标量成员及重复次数。以上仅用于可信磁盘规格，不能扩大生成草案的公共 API。

V5 已补齐可信磁盘规格的受限计算计划；本段扩展前面各批的读取限制，不改变生成草案和默认 Rust。回调先完整编译为固定 AST，由固定解释器执行，不发送用户源码给 eval，也不调用任意对象方法。预检验证结构；运行时仍核对类型、元素、上限和真实断言。

- `then` 可声明局部 `const/let`，对本回调的 let 赋值，在 `each/forEach` 中计算数量、最后匹配值或收集文本，使用短路、三元和只读 `if` 分支断言。局部字面量数组可 push；不改回调参数、请求快照、DOM 或外部状态。不支持 while、任意循环、动态属性写入或任意 JS。
- 集合支持受限的 map/filter/find/findIndex/some/every、下标和整数下标计算；节点列表仍先经 Array.from 转数组。两个历史和计数可共用一次观测，空末项为 undefined，后续直接取字段失败。`eq/not.eq` 保留类型及引用相等语义，deep.equal 保留数组中的 undefined/null 区别，have.members 仍仅支持标量和重复次数。参数类型错误不强制转换成成功。
- 支持纯辅助函数、局部箭头函数、传入块状箭头回调，和唯一命令链参数的一次展开。回调使用调用处的词法静态值与显式参数，不能读取辅助函数内部的同名局部变量。DOM 查询可使用文本局部参数，运行时拒绝非文本。同步 return 只能是末条完整 JSON 或 undefined，不得混合任务；节点和含缺失成员的返回值拒绝转为 JSON。
- 同步 expect 全部通过后，按源码顺序派发任务；分支、遍历不能排队任务。每块最多 128 条语句，单条表达式最多 64 步读取或运算，表达式/分支最多 32 层，辅助展开最多 6 层、任务最多 64 条，解释器最多 20000 步。数组最多 1000 项，保留原请求采集最多 64 条和 1 MiB 的限制。
- 响应支持 `const page=Number(req.query.current)`、安全整数算术及 `Array.from({length:动态整数},(_,i)=>Row(...))`。Number 仅接受可得安全整数的十进制标量，空串为 0；拒绝十六进制、无穷、非整数、不安全整数和零除结果。长度必须在 0..1000，结果最多 1 MiB。动态响应仅纯 const、标量转换、长度映射工厂、trim/includes、条件表达式和最终 `req.reply({body,statusCode?,delay?})`；不支持 JSON.stringify、状态写入或分支后的更新。状态码 200..599，delay 0..300000 毫秒；fetch/XHR 与原生资源都执行延迟。
- 请求对象投影允许末级字段 `req.query.name || ''` 的空串回退；仅支持这一固定采集形态，不能推断支持任意采集算术。文本可用固定的 `/^\d{4}-/.test(text)` 筛选日期前缀和既有空白归一化，不支持通用正则执行。

V6 完成范围（可信磁盘 Rust + Node）。本段扩展前述 V5 的只读、静态存储和单次点击限制；不改变默认 Rust、会话覆盖和生成草案的公共 API。先完整编译所有分支为固定 AST，再由固定解释器执行；不会 eval 原脚本或开放任意方法调用。整份预检通过仅证明结构可执行，类型、前置、断言和终态仍须实跑核验。

- 存储：在 `window().then` 中支持 localStorage / sessionStorage 的 getItem、setItem、removeItem、clear，键和值运行时必须为文本，可来自已允许的读取与计算；支持受限 JSON.parse / stringify、startsWith。可与同步断言和允许的动作同块执行。只有命令实际执行时才读写当前源；坏 JSON、缺失中间字段、错误类型和大小超限均失败。应用启动可能覆盖存储前置，必须核对实际终态。
- Vue：只读节点 `__vue__`、`$children`、`$parent`、`$options.name`，以及 `systemTime/loading/disabled/timer/username/loginForm/codeForm`；store 仅 `state.form.backRoute`。可检查 isEnd / handleSizeChange 的函数存在性，仅能调用 handleSizeChange(1..1000)；仅 timer 可写，值为 0..300000 安全整数。框架实例仅作为本例受限活引用返回到后续 then；导航后引用失效会报错，不序列化为 JSON。不开放任意组件方法、字段或 store mutation。
- 控制流与动作：局部 let、数组 shift/spread、数据条件 while（每循环最多 1000 次）、局部纯递归箭头（调用最多 64 层）；顶层静态标量数组 for-of 按源码展开。HTMLElement.click、HTMLInputElement.value 文本写入、new Event('input'/'change',{bubbles:true}) 与 input.dispatchEvent 使用原页面节点；每回调最多 64 次副作用。纯辅助函数、谓词和遍历内禁止页面副作用，包含 return 表达式中隐藏的动作。原生点击成功只说明已调用，不保证真实用户可操作或导航成功，须保留业务终态断言。历史规格可调用应用原有 window.__rsaEncrypt(text) 加密钩子；钩子缺失或不返回文本即失败，不实现加密算法，也不开放其他 window 函数。
- 排队语义：同块同步 expect 全部通过后，才派发已准备的 cy.task 和动态 setCookie，按源码顺序执行且失败取消后续命令。动态 Cookie 值必须为文本。页面动作按原源码先后执行；断言前已经发生的页面动作不回滚。should / and 继续只读重试。顶层任务参数读取队列构建时的状态初值；请求回调和独立 then 读取执行时的值，初值日志不能作为命中证据。
- 状态响应：已有 intercept 的请求回调可按允许的 query/body 和局部分支更新计数、布尔、直接动态对象键、push 历史或 Set.add，并据此构造响应。每条可达路径必须恰好一次 req.reply；变量只能绑定一个路由。按请求开始顺序处理，同请求校验完整响应及全部状态后才原子提交；失败不提交部分状态。数字保持安全整数、布尔/对象/数组保持声明类型。历史、Set 和对象最多 64 项（Set 满后重复成员允许）；状态及响应分别最多 1 MiB。测试与尝试重建状态，辅助函数多次调用不会共享错误状态槽。先消费 wait 不会清掉历史。
- 浏览器：状态响应使用原生网络拦截；Chrome 覆盖 GET 与可同步读取的 POST 文本/JSON。Firefox 已验证 GET，无法同步读取的 POST 请求体会明确失败，不推断支持。系统 WebView 在注册状态响应前明确拒绝。普通静态路由仍按原有浏览器能力执行。跨浏览器不兼容不得静默降级为真实请求。
- 异常：仅兼容原脚本显式 cy.on('uncaught:exception',()=>false)、单参数箭头无条件 return false，或 `{thrown=err;return false}`。捕获变量须独立、未绑定的 `let thrown=null`；仅保存 name/message，消息最多 1 MiB。默认报告只记类型，显式捕获才向脚本提供消息。忽略详情保留类型，不自动打印消息；每用例、每尝试重置策略和捕获状态。其他事件、条件策略和任意回调仍不支持。断言、任务和上限错误仍失败，不得自动添加忽略策略掩盖应用异常。
- 上限：沿用每块 128 条语句、表达式/分支 32 层、辅助展开 6 层、排队 64 条、解释器 20000 步、数组 1000 项与结果 1 MiB；增加的循环、递归、动作上限另行计数，触顶报错而非截断或记成功。

V6 对当前首页/登录 50 份、378 条原始样本完成整份预检；这是样本结构兼容率，不是 Cypress API 覆盖率或业务通过率。V7 处理更多真实项目、跨浏览器/系统 WebView 差异和稳定重放证据；任意 JavaScript、通用 Vue/事件/插件运行时继续使用官方 Cypress。手动回归使用 manual 模式，不新增轮次、探索记录或自动生成用例；日志观察项不替代终态断言。

每条 `cy` 链从 `none` 开始。按 `from` 检查前置对象，按 `yields` 推进，`same` 保留对象。`args` 是位置参数，`min` 缺省时全部必填，`options` 只能作为末尾对象。断言表中数值是断言名之后的参数数量；先按对象查，再查特殊限制。未指定浏览器时只生成通用能力。

命令的 `note` 中有按参数变化的返回值，优先于默认 `yields`。例如 `its('length')` 返回 `number`；`invoke('text')`、`invoke('val')` 和 `invoke('attr', name)` 读值，`invoke('val', value)` 写值后保留元素。`should` 和 `and` 只传属性名时，`have.attr` 返回文本，`not.have.attr` 返回 `undefined`；附加期望值（包括 `''`）时保留元素。按 `assertionAliases` 归一化断言名后再查对应对象的断言表。

动作按 `actions` 和命令 `note` 核对。`type` 只接受非空文本，特殊键限 `typeKeys` 的键名，格式为 `{键名}`，可与文本混用。`force` 只适用于 `click`。涉及浏览器可信输入、系统弹窗、组合快捷键等超出合成事件的能力，保留原测试点。

缺少等价 API 时，在摘要保留「待支持：测试点、原预期、缺少的 API 或浏览器能力」，与缺少业务证据的「待确认」分开。不要把 mock、页面打开或脚本可解析当作业务验证。

V7 增加可信磁盘 Rust + Node 的元素数量区间断言：`should/and('have.length.greaterThan'|'have.length.above'|'have.length.lessThan'|'have.length.below', 整数)`。按查询的元素数量重试，成功后保留元素集合，允许继续 `first/last/find`；不能用于 JSON、字符串或请求命中对象，数字字符串也会拒绝。默认 Rust 和生成草案仍以原 `api.json` 为准，不生成这些磁盘扩展。

V8 第一批增加可信磁盘 Rust + Node 的局部命令链变量：在用例、钩子或命令辅助函数内独立声明 `const link=cy.get('a')`（也可从 contains 开始），随后连续调用 `link.should(...)`、已支持的元素查询、invoke/its/as 或静态动作。编译时接到同一条命令链，初始化和动作不会因引用而重新排队；沿用查询超时、空集合断言和失败取消。变量与普通别名可同名，但不支持变量复制、传参、返回、重赋值、遮蔽、回调捕获或跨用例共享。辅助函数和静态循环可声明各自的局部变量。新命令链、其他辅助调用、非空循环或运行时状态声明会结束旧变量的连续调用范围，之后再引用明确拒绝；本批不模拟 Cypress 的交错链关联。回调断言、then、数量区间扩展等尚不用于这些变量。每个变量累计最多 4096 条命令。默认 Rust、会话覆盖、生成草案及公共 api.json 均不扩展。

变量方法限 get/contains/find/first/last/eq/filter/children/closest、参数式 should/and、invoke/its/as、click/type/clear/check/uncheck/select/trigger，各方法仍受原前置与参数限制。变量延续上一次返回的对象，不自动恢复初始化元素。例如 `link.should('have.attr','href')` 后是文本，随后再 `link.invoke('attr','href')` 会被预检按错误前置拒绝；官方 Cypress 16.3.0 的独立夹具也在该形态报错。原始 `hangqing-submenu.cy.js` 的阻塞因此由第 11 行语法不支持推进到第 13 行对象不匹配，仍不能计作通过，不得自动改写原稿或预期。带第三参数的 `have.attr` 保留元素；这只是语义说明，修订原测试须单独评审。

原始轮次报告新增 `replay-provenance.json`，与 `evidence.json` 一起保留。使用 `npm run verify:replay -- 基线报告目录 重放报告目录` 对比源码/覆盖、活动配置、二进制、完整浏览器安装版本、运行参数、顺序、观测和逐次终态；源码/配置运行前后变化或证据缺失时为 INCOMPLETE。一致为 MATCHED，仅表明已记录执行一致，`exactReplay` 仍为 UNVERIFIED；身份、初始夹具和服务端数据需独立恢复及取证。工具不执行动作、不新增轮次，不将失败改成通过。

Firefox 在项目显式启用 `testIsolation:true` 时，于实际执行的规格文件之间释放并重建浏览器进程，发出 `browser isolation` 事件；保留首次启动的 viewport 参数与插件进程，失败用例不会因此自动重试。后续浏览器启动失败时保留此前逐条结果，并记录重建失败；停止时保留已完成结果。未开启隔离的项目不重启浏览器，保留原有跨规格状态；长批次和单份大规格仍需实测资源上限，不能宣称已由该措施解决所有内存问题。页面脚本异常、浏览器协议错误和资源不足分别保留，后续环境失效不能算作业务缺陷。
