# Cypress Tauri 产品需求文档

版本以当前代码为准。这是 Cypress `open` / `run` 主路径的独立桌面重写，不是完整 Cypress，也不按像素还原原界面。

## 1. 产品概述

| 项 | 说明 |
| --- | --- |
| 名称 | Cypress Tauri |
| 形态 | macOS 桌面应用，壳用 Tauri 2，运行内核用 Rust |
| 被测对象 | 已有的 Cypress E2E 规格，优先是 `xhhp-front` 的 `cypress/e2e` |
| 被测页面 | 独立浏览器窗口里的真实页面，不是 iframe |
| 默认地址 | 规格项目的 `baseUrl`，`xhhp-front` 为 `http://127.0.0.1:8888` |

用户打开一个带 `cypress.config.js` 的项目，勾选规格，选浏览器，运行。日志按用例分组，能看到通过、失败和失败原因。

## 2. 要解决的问题

现有规格已经用 Cypress 写法写好。需要一个能在本机打开这些规格、在真实页面上执行命令、并把失败留在界面和终端里的运行器。不依赖 Cypress 的 Electron 壳、组件测试、时间旅行和 Cypress Cloud。

## 3. 使用者

本机开发者。他们已经有 Cypress 规格和被测前端，要在桌面里选规格、选浏览器、看某一步为什么失败。

## 4. 目标与非目标

**目标**

- 扫描项目里的 E2E 规格并列出。
- 在系统 WebView、本机 Chrome 或 Firefox 中执行规格。
- 支持登录和首页规格里已经用到的命令子集。
- 失败时界面日志和启动终端都能看到用例名、命令和错误。
- 交互模式下保留被测窗口，可从某一行起跑，前置步骤一起执行。

**非目标**

- 组件测试、Cypress Cloud、时间旅行、录制回放。
- 把任意 JavaScript 当引擎执行。`.then`、`cy.window()`、`cy.task` 只提取规格里已经出现的固定写法。
- 拦截条件分支。`req.reply` 会收成一份静态响应，`if (req.query.type)` 不会在运行时再判断。
- 像素级复刻 Cypress 启动器。

## 5. 主流程

1. 打开项目目录，或载入内置示例。读取 `cypress.config.js` / `.ts` / `.mjs` / `.cjs` 里的 `baseUrl` 和规格匹配规则。默认规则是 `cypress/e2e/**/*.cy.{js,jsx,ts,tsx}`。`baseUrl` 可在界面里改。
2. 勾选规格。浏览器默认是 Tauri 自带的系统 WebView，也可改成本机 Chrome、Chromium、Edge、Brave 或 Firefox。模式为交互或无头。无头只适用于外部浏览器。
3. 点运行。通过数、失败数和状态实时更新。日志按用例分组，默认收起。点一行展开或收起。点某一行的运行，会先跑该行之前的前置步骤，再停在这一行。
4. 失败时，界面日志写出错误。启动应用的终端同时打印：规格、用例、命令、错误内容。
5. 可随时停止。命令行等价入口是 `cypress-tauri run --project 目录`，可加 `--headed`。

## 6. 功能需求

### 6.1 项目与规格

- 必须能打开含 Cypress 配置的目录，并列出匹配到的规格。
- 配置里的 `baseUrl` 作为访问根地址。界面留空时用配置值。
- 只支持 `describe` / `context`、`it` / `test` / `specify`，以及 `.skip`、`.only`。
- 支持 `before`、`beforeEach`、`after`、`afterEach`。
- 支持把一段命令收成函数，调用时按参数重放。支持 `(参数) => ({ ... })` 这种行工厂，供列表数据使用。
- 解析失败时，整条规格记为失败，并带上行号和原因。

### 6.2 浏览器

- 默认 WebView：页面内的 `fetch` / `XHR` 可拦截。不能拦截其它网络栈。
- Chrome 走 CDP。Firefox 走 BiDi。
- 交互运行时复用已打开的被测窗口，不每次关掉再开。
- 可检查所选浏览器能否启动。
- 页面在文档开始时带上 `window.Cypress`，让被测应用挂上测试专用的加密函数。

### 6.3 命令

默认命令超时 4000 毫秒。`{ timeout: N }` 和 `{ force: true }` 生效。选项对象里的 `log`、`multiple`、`withinSubject` 忽略。

| 类别 | 支持 |
| --- | --- |
| 导航 | `visit`、`reload`、`go`、`url`、`title`、`location`、`viewport` |
| 查询 | `get`、`contains`（1 或 2 个参数）、`find`、`filter`、`parents`、`eq`、`first`、`last` |
| 动作 | `click`、`dblclick`、`rightclick`、`type`、`clear`、`check`、`uncheck`、`focus`、`blur`、`select`、`submit`、`scrollIntoView`、`trigger` |
| 别名与等待 | `as`、`wait`（毫秒或 `@别名`）、`get('@别名')`、`get('@别名.all')` |
| 网络 | `intercept` 后 `.as()`。后注册的同路径拦截覆盖先注册的。可带延迟 |
| Cookie 与存储 | `getCookie`、`setCookie`、`clearCookies`、`clearLocalStorage` |
| 其它 | `invoke('text')`、`invoke('val', 值)` |

`filter` 接受 `:visible`、CSS 选择器，或 `(i, el) => el.textContent.includes('…')` 这种正文包含判断。`parents` 从当前元素向上找匹配祖先，不包含自身。

`contains` 在多个匹配里优先可见、文本更短的那个。`type` 的 `{enter}` 会发出 `keydown`、`keypress`、`keyup`。`{ force: true }` 的点击用鼠标事件，禁用按钮也能收到。

### 6.4 断言

`should` 与 `and` 相同。元素上支持：

`be.visible`、`exist`、`not.exist`、`be.disabled`、`be.enabled`、`be.checked`、`not.be.checked`、`be.empty`、`not.be.empty`、`contain`、`include`、`not.contain`、`not.include`、`have.text`、`eq`、`have.value`、`have.class`、`not.have.class`、`have.attr`、`have.length`、`match`。

另外：

- `invoke('text')` 之后可比较数字：`be.lessThan`、`be.greaterThan`。
- `wait('@别名')` 之后可检查这次请求的 URL 是否包含某段，以及 JSON body 是否有某个字段。
- Cookie 可读值并做相等、包含、空值判断。
- `@别名.all` 用命中次数做 `have.length`。

可见性、存在性和文本类断言会在超时内重试。

### 6.5 从回调里提取的固定写法

这些不是通用 JavaScript 执行，只认规格里已经出现的形态：

- `parseInt` 后的 `lessThan` / `greaterThan`。
- `cy.setCookie` 配合页面上的 `__rsaEncrypt`，明文先加密再写入。Cookie 值按 `encodeURIComponent` 写入，供 js-cookie 读回。
- `xhr.request.url` 的包含判断，`xhr.request.body` 的 `have.property`。
- `location.pathname` 的相等、包含、不包含。
- `expect(count).to.be.greaterThan`，读最近一次拦截命中数。
- `sessionStorage.clear`、`localStorage.setItem` / `getItem` 且 `not.be.null`。

### 6.6 日志

- 命令只记一次。展开状态不因刷新重复插入行。
- 用例分组默认可收起。点行展开或收起，点运行才执行。
- 从中间某行运行时，该行之前的步骤作为前置一起跑，后面的步骤变暗。
- 失败输出到启动终端，格式为规格、用例、命令、错误正文。

## 7. 界面

冷灰色仪表盘。

- 左侧：项目路径、`baseUrl` 和规格列表。
- 顶栏：浏览器、交互/无头、检查浏览器、运行、停止。
- 中部：通过数、失败数、状态。
- 下部：日志。提示语为「点一行展开或收起，点运行才执行，前置步骤会一起跑」。
- 页脚说明 WebView 的拦截范围，以及不含组件测试、时间旅行和 Cypress Cloud。

## 8. 验收

以 `xhhp-front` 的真实规格为准，被测服务在 `http://127.0.0.1:8888`。

- `login.cy.js` 与 `home.cy.js` 能完成解析，不因语法子集报错而整文件中断。
- 勾选后能跑完，通过与失败计数和日志一致。
- 登录相关：空密码提示、回车提交、加载按钮文案、隐藏重复按钮要点到可见的那个、记住密码回填、加载中连点、失败配置拦截、`not.have.class`、成功提示可见。
- 首页相关：行工厂生成的列表数据能进拦截响应；按卡片标题筛选；从单元格找到所在表格行。
- 失败用例在终端有对应错误，不只有界面红字。

## 9. 当前不做

- `cy.task`。
- `cy.window().then` 里随意访问 Vue 实例。
- 拦截函数里的任意 JavaScript；已支持按查询参数选择固定 `req.reply` 分支。
- `httpOnly` Cookie。
- 别名除命中次数、最后一次 URL 和 body 以外的行为。
- 组件测试、时间旅行、Cypress Cloud、截图时间轴。

## 10. Pi AI 工作区

- 导航包含运行、生成 / 更新和设置；保留项目选择、逐条运行和实时计数。
- 使用 `@earendil-works/pi-ai`、`pi-agent-core`、`pi-coding-agent` 的实际 SDK，通过本地 Node JSON Lines 服务通信。
- 设置支持提供商、模型、OpenAI 兼容地址、API Key、Skill 路径和生成项目默认保存目录。密钥保存在本机权限为 0600 的设置文件中，接口只返回是否已保存。
- 生成页提供链接探测、项目代码、现有自动化规格、需求文档 / 文字四类依据，可独立或组合使用；支持批次项目、当前项目单规格和更新已运行用例。链接模式无需先打开项目或运行用例，默认选择 `code-test-design` Skill。
- 输入 HTTP(S) 链接后在独立系统 WebView 中等待页面加载，读取标题、DOM 和链接。探测窗口保留，可登录后重新探测，不影响运行中的被测页面。
- “用例生成”为可折叠区域；页面链接、证书忽略开关和探测按钮同行，Skill 与刷新按钮同行，生成 / 取消按钮与要求标题同行。生成完成后自动收起用例生成区域及 AI 实时输出，审阅区域自动展开。
- 页面探测结果提供编辑按钮，可修改 JSON 中的页面依据；校验格式及长度后用于后续生成，不执行编辑内容。编辑未保存时阻止提交；取消编辑保留原探测结果。
- 每次生成一批规格，逐文件展示源码和运行器语法检查结果。“审阅本批次项目”支持展开 / 收起，规格代码在保存前可编辑；修改后生成新草案 ID，重新校验整批规格，旧版本不能再保存。配置及路径由系统维护，已保存的批次不允许在此处覆盖修改。检查通过后按目录保存为独立 Cypress 项目，含配置、`cypress/e2e/` 下的规格及 `.cypress-tauri-project.json` 批次信息；不覆盖同名目录。
- 默认保存目录为 `~/.cypress-tauri/projects`，可在设置中修改，也可为单批次另选目录。保存后可直接打开到运行页。
- 统一“生成 / 更新”入口支持在当前项目内生成单个规格。点击运行日志中的用例标题仅选中用例；只有点击“AI 调整”按钮才打开右侧“AI 调整单条用例”面板。面板已打开时，切换用例会更新对应规格、页面说明、用例说明和步骤，并定位到顶部；关闭或按 Escape 后，选择其他用例不会重新弹出面板。离开运行页或更换项目时隐藏面板。小三角独立控制展开与收起；选择用例不触发测试重跑或 AI 请求。若已记录 `have.attr href` 断言，选择该用例时会打开最后一条断言中的链接目标，协议相对或相对地址使用项目 baseUrl 解析；这仅用于查看页面，不修改原规格或插入点击命令。运行中先等待命令边界暂停确认，跳转后保持暂停，须显式继续。页面跳转仅支持保留中的系统 WebView，继承该窗口证书策略；拒绝非 HTTP(S) 或内嵌凭据地址，返回实际跳转后的 URL 与脱敏页面证据。页面加载期间禁止重跑、切换项目或提前继续。没有 href 断言时只切换面板内容。重复选择当前用例保留填写中的说明，AI 操作或页面加载未结束时禁止切换目标。支持流式输出和取消。
- 调整前在命令边界确认暂停；读取到的当前页面与用户指定的页面上下文一起传入，继续运行由用户明确操作。
- 调整用例不要求选择 Skill。调整面板结构化显示指定页面、用例说明和已记录的步骤，可选择单步并填写对应调整说明。
- AI 调整结果作为当前会话中的内存覆盖传给运行器，不调用源文件写回流程；再次调整时以上次覆盖为输入。可用“返回原用例”清除该规格的覆盖，重新运行时读取磁盘原规格。覆盖仅保留在当前应用会话，不写入用户项目或本地存储。
- 日志中的用例和步骤在各自行的左侧提供运行按钮，不在侧栏单独列出。步骤按记录顺序编号，单步运行会执行此前置步骤并停在所选步骤。
- 调整用例返回完整规格草案与可选页面脚本，展示差异及源码；完整源码对照用红色高亮修改前移除或替换的内容、绿色高亮修改后新增或替换的内容，并保留其余源码。规格通过运行器解析检查后才允许叠加为内存覆盖。原有单规格生成入口仍可审阅并写入规格文件，写入前检查原文件变化并备份。页面脚本单独审阅、单独执行。
- 整条用例重跑会执行结束清理步骤，按真实结果显示通过、失败或停止；运行日志中的用例、已执行步骤和右侧提案区直接显示结果及失败原因，统计同步更新。只有执行至指定步骤的定点运行显示“停在第 N 步”，不计为整条用例通过。
- 保存不会替换当前运行已解析的命令；结束当前运行后重跑该用例，才读取新规格。
- 开发环境需 Node.js 22 和 `npm install`。当前桌面壳从源码目录启动 `ai/service.mjs`，独立分发时仍需打包 Node 服务及其依赖。
- 验证命令：`npm test`、`npm run build`、`cargo test -p cypress-tauri --lib`、`cargo test -p cypress-core`。桌面集成验证使用 `npm run test:desktop`，覆盖无运行会话时的链接探测、生成、保存、打开和执行，以及暂停调整流程。
- 服务协议、认证、Skill 发现与备份位置见 [ai/README.md](ai/README.md)。
