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

每条 `cy` 链从 `none` 开始。按 `from` 检查前置对象，按 `yields` 推进，`same` 保留对象。`args` 是位置参数，`min` 缺省时全部必填，`options` 只能作为末尾对象。断言表中数值是断言名之后的参数数量；先按对象查，再查特殊限制。未指定浏览器时只生成通用能力。

命令的 `note` 中有按参数变化的返回值，优先于默认 `yields`。例如 `its('length')` 返回 `number`；`invoke('text')`、`invoke('val')` 和 `invoke('attr', name)` 读值，`invoke('val', value)` 写值后保留元素。`should` 和 `and` 只传属性名时，`have.attr` 返回文本，`not.have.attr` 返回 `undefined`；附加期望值（包括 `''`）时保留元素。按 `assertionAliases` 归一化断言名后再查对应对象的断言表。

动作按 `actions` 和命令 `note` 核对。`type` 只接受非空文本，特殊键限 `typeKeys` 的键名，格式为 `{键名}`，可与文本混用。`force` 只适用于 `click`。涉及浏览器可信输入、系统弹窗、组合快捷键等超出合成事件的能力，保留原测试点。

缺少等价 API 时，在摘要保留「待支持：测试点、原预期、缺少的 API 或浏览器能力」，与缺少业务证据的「待确认」分开。不要把 mock、页面打开或脚本可解析当作业务验证。
