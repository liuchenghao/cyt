# 官方 Cypress 接入：改动、依赖与体积评估

## 桌面运行器选择

| 运行器 | 适用场景 | 首页和登录 50 份原始规格的执行预检 |
| --- | --- | --- |
| Rust（默认） | 项目 API、生成用例、会话覆盖，不加载项目插件 | 登录 R4、R9，2 份共 11 条 |
| Rust + Node | 可信项目的磁盘规格，支持项目 `cy.task`、受限的 `req.reply`、DOM 数组、条件点击与嵌套队列 | 登录 R2、R4、R6、R7、R9、R13–R20、R14b，首页 R4、R7、R8、R9、R10、R17、R21、R22 和缺陷取证，23 份共 123 条 |
| 官方 Cypress | 复杂拦截、动态 DOM 运算、其他 JavaScript 回调及插件 | 由官方运行器编译和执行，不使用 Rust 预检 |

## Rust 补齐路线：V3 / V4 阶段验收（2026-12-29）

Rust + Node 从 17 份 80 条增至 **21/50 份、105 条**。登录 14/22 份，首页 7/28 份。42% 是整份规格的预检兼容率。新增首页 R4（状态判定表，8 条）、R7（三卡请求隔离，5 条）、R8（问卷交互，6 条）、R10（异常响应，6 条）。

| 阶段 | 本次支持的行为 | 验收证据 |
| --- | --- | --- |
| V3 DOM / jQuery | 限定范围查询、元素下标、HTML / 属性 / 值、逐行文本列和禁用后缀、条件原生点击 | R4 逐行核验按钮和标签；R8 HH5 核验两条下拉选项，HH6 在问卷卡内点搜索，断言请求 `status=4`。Chrome / Firefox 夹具检查同名目标、未命中、禁用与显式重复点击。 |
| V4 `then` 队列 | 同一回调取一次快照，先完成同步断言，再依次执行多条任务和嵌套命令。每条任务单独计时、报告、可停止；末条返回值可用于后续断言 | R7 GG1 同一回调记录两路请求并核验类型与次数；R10 JJ4 依次记录两项分页文本。夹具验证参数不会被中间的输入修改污染，任务保留 JSON 类型，失败、停止和单步边界阻止后续派发。 |

仅限可完整解析的磁盘脚本。每个 `then` 最多 64 条展开命令、最多嵌套 6 层。原生点击只支持回调末尾的节点存在或长度保护，不重试；命令成功不证明点击后的业务状态。`should` / `and` 仍只做可重试的读取。剩余 29 份还涉及状态化拦截、动态数组与参数、通用控制流、Vue 实例、存储写入和事件。V5 仍需扩展数组运算和断言，V6 处理窗口、存储和事件，V7 做整批回归。任意 JavaScript 使用官方 Cypress。

macOS Chrome 手动运行 21 份原始规格，**104 条通过、仅 NN2 失败，`log` 任务成功 92 次**。新增 25 条全部通过。HH2 虽然通过，但“是否含已停止发布”为 `false`，该文案只打印、不参与断言；JJ4 两项分页文本都为空，同样只记录。R21 的 UU4 断言三个卡片分别有 4、7、1 行；R22 的 VV3 仅记录小数总数，VV4 只断言渲染 1 行，未断言分页总数文字。日志显示 VV3 为“共 7.5 条”、VV4 为空。R17 QQ6 只打印日期文本；登录 R14b 直接拼接的计数是排队时初值，不能充当对应业务断言。

复跑环境：禁用外部代理，本地服务为 `/xhhp-api/public/systemInfoConfig` 和 `/xhhp-api/public/systemDateTime` 提供 HTTP 200、业务码 200 的固定响应（`data` 分别是字符串 `"{}"` 和 `"2026-12-04 10:00:00"`），其余沿用原脚本。前一批 66 条在两个启动接口均返回 404 时出现两条全局提示，正文多出 20 个字符，NN2 和 PP1 均失败；补齐这两个接口后仅 NN2 失败。

登录 R18 NN2 的模拟响应为 HTTP 200、业务码 500。全局响应拦截器先显示“key 无效”，随后页面的空 `catch` 接收异常。独立观察：提示出现 1.2 秒后 `#app` 正文长度为 0，`document.body.innerText.trim()` 长度为 6；4.2 秒后两者才都为空。原脚本要求 1.2 秒时整个正文为空，故保留失败并取消该回调排队的日志。这里的 `document` 是被测页面；在官方 Cypress 中全局 `document` 可能指运行器页面，应使用回调参数的 `win.document` 指明观测对象。

可运行不代表每个业务预期都经过断言。登录 R7 的 BB1 在模拟响应延迟 1500 ms 时点击两次（第二次为强制点击），两次实跑都记录 `phoneCode 次数=2`。原脚本只打印次数；要验收防重复提交，需明确观察窗口，并在完成后断言 `cy.get('@phoneCode.all').should('have.length', 1)`。此处是模拟请求次数，不能据此判断短信实际发送量。

预检：`TTT_HISTORY_SPECS=/path/to/cypress/e2e cargo test --locked -p ttt-core --lib historical_run_inventory -- --ignored --nocapture`；在命令前增加 `TTT_HISTORY_TASKS=1` 可切换 Rust + Node。原项目、本地应用和上述启动接口就绪后，用 `TTT_TASK_PROJECT=/path/to/project node scripts/rust-dev.mjs test --locked -p ttt --lib rust_node_login_history -- --ignored --nocapture` 复跑这 21 份规格。此回归检查要求精确复现上述唯一失败；可设置 `TTT_TASK_RESULT` 指向不存在的 JSON 文件以单独留证。

支持 `req.reply({body, statusCode?, delay?})`，按查询字段匹配有序分支或局部三元表达式，可引用静态数据工厂和固定长度 `Array.from`。每条路由可绑定多个独立变量：计数、标志、最新的 `req.body` / `req.query` 或按发起顺序追加的历史数组。仅更新变量时保留真实请求。计数与采集可按查询字段过滤，每份历史最多 64 条、合计 1 MiB，不因 `wait` 消费响应而清零。每次尝试重建路由。`then` 读取一次快照，同步断言通过才调用任务；支持页面正文、存储、两个 location 字段和元素文本。日志可截取文本，断言仍检查全文。具体限制见 [runner-api](.agents/skills/runner-api/SKILL.md)。

Rust + Node 保留 Rust 浏览器控制、手动定位和轮次功能。切换项目后需重新选择该模式。首次执行任务才加载磁盘上的 `cypress.config.js/.cjs/.mjs`，项目需已安装配置所依赖的模块。仅支持 `e2e.setupNodeEvents` 中的 `on('task', …)`，不会运行 Cypress 的其他生命周期。任务共享本次运行的插件状态，超时或停止时关闭任务进程。使用其他插件、TypeScript 配置或动态回调时，请在运行页改选「官方 Cypress」。

## V5 第一批验收：节点数组、同次比较与错误定位（2026-12-29）

本批已完成。Rust + Node 从 **21/50 份、105 条** 增至 **23/50 份、123 条**，整份规格预检兼容率为 **46%**。登录仍为 14/22 份，首页增至 9/28 份。默认 Rust 保持 2/50 份、11 条。新增首页 R9 的 6 条和首页缺陷取证的 12 条。该比例只统计完整解析的规格，不能当作业务通过率或所有 Cypress API 的覆盖率。

| 已完成能力 | 验证内容 |
| --- | --- |
| 节点列表转数组 | `Array.from(querySelectorAll(...))` 上限 1000 项；超限失败，不截断。支持固定下标和数量。 |
| 受限集合运算 | 节点文本 `find/filter/some/every/map`，支持静态等式或 includes、trim 与空白归一化。字符串数组保留空值与重复项，支持长度、固定下标、成员和数组比较；逐项 slice 只影响日志。 |
| 文档读取与跨元素比较 | 文档查询、body HTML、显式同节点三元保护。`eq/not.eq` 比较同回调内、同类型的文本、数量或布尔值，双方使用一次页面观测。 |
| 静态存储与响应字段 | 单独窗口回调的静态 localStorage 写入复用现有命令。静态响应对象直接 undefined 字段省略，null 保留。 |
| 页面异常与原始行号 | Rust + Node visit 前安装脚本异常监听，失败阻止后续任务。报告保留异常类型、expect 序号和原源码行；轮次 UI 跳转到对应版本并高亮，复制代码不带行号。 |

原 105 条在修正本地服务模块路径后，实跑 **104 条通过、1 条原有 NN2 业务失败、92 次任务成功**。新增 18 条实跑 **6 条通过、12 条失败、6 次任务成功**。新增失败全部来自故意验证缺陷的原始脚本：11 条业务断言失败，D3 在加载时抛 SyntaxError。合计执行 23 份原始规格，**110 条通过、13 条失败、98 次任务成功**。两批均使用 `manual:true`，不新增测试轮次或 AI 探索记录。

| 缺陷取证示例 | 原始源码行 | 实际结果 |
| --- | ---: | --- |
| D1 状态标签 | 34 | 实际 0，要求至少 1 |
| D2 两张卡片禁用状态一致 | 55 | 问卷 false，评估 true；失败前未派发日志任务 |
| D3 损坏 JSON 后不白屏 | 61（visit） | 页面未捕获 SyntaxError；与官方 Cypress 的应用异常类型一致 |
| D5 只渲染 5 行 | 94 | 实际 12 行，期望 5 |
| D12 两个功能不共用权限 | 200 | 实际仍有问卷入口 true，期望 false |

D3 的页面 ErrorEvent 只返回 `Script error.`，Chrome 调试协议保留 SyntaxError 类型。运行器使用该类型补充通用异常，避免复制损坏存储值到报告；其他浏览器无法补充时可报告通用 Error。此监听器仅检查未捕获脚本异常，不拦截资源加载失败，也不将未处理的 Promise 拒绝直接判失败，业务终态仍需断言。任意 `cy.on` 和项目支持文件的其他异常策略尚不兼容。

本批检查：核心 **86 通过、3 项需外部环境的测试跳过**；桌面 **19 通过、3 项历史回归测试跳过**（其中两项已按上述环境单独实跑通过）；前端与 AI 相关 **20 项通过**。Chrome 与 Firefox 夹具验证了集合操作、空值与重复项、跨值比较、失败取消任务、超限和页面启动异常；前端夹具验证两轮不同源码行的切换、跳转、高亮及源码文本保存。

证据目录：`/tmp/ttt-v5-HPYtcU/`，`inventory.txt` / `default.txt` 是两种模式的预检，`history-fixed.json` / `.log` 是原 105 条，`v5-final.json` / `.log` 是新增 18 条，`core.log` / `desktop.log` / `frontend.log` 是本批检查记录。官方对照仍见 `/tmp/ttt-preflight-official-3Dm9lQ/`。

复跑临时 Vue 服务时需为入口配置项目 `node_modules` 的 `NODE_PATH`。之前从 `/tmp` 直接启动，SVG loader 无法解析 `webpack/package.json`，导致问卷路由组件编译失败，NN1 留在 `/login4n`；两个模拟启动接口均为 200 仍不能排除此环境故障。修正模块路径后 NN1 恢复为 `/survey/my`，没有增加等待或修改原业务脚本。其余未模拟 API 只返回本地 404，不代理到外部服务。

| 后续阶段 | 剩余工作与当前首个阻塞示例 |
| --- | --- |
| V5 后续批次 | 请求历史数组的筛选、对象投影、动态末项与参数计算；`Number`、动态 Array.from 长度、受限 let/each 赋值和回调辅助函数。首页 R11 第 59 行 Number、R12 第 25 行 cb、R1 第 93 行 let 尚未支持。 |
| V6 | 通用窗口和存储回调、事件、Vue 实例与状态化拦截；首页 R23 第 48 行 on、R28 第 47 行动态存储写入仍阻塞。 |
| V7 | 剩余 27 份规格的完整回归、各浏览器证据及逐条终态核验。先完整解析，再执行保留真实失败的原脚本。 |

V5 第一批的静态存储和异常检测是为缺陷取证提前接入的有限能力，不表示 V6 完成。所有新增能力仅用于显式选择的可信磁盘规格；生成草案仍按公开 `runnerApi`，其接口清单没有扩大。

## V5 第二批：请求历史集合计算（2026-12-29）

本批补齐一个请求历史快照内的纯读取步骤：按静态参数或字段筛选、标量映射与静态对象投影、连续 filter/map、固定下标、同集合 `list[list.length - 1]`，并可与 JSON 日志和多条 expect 共用。操作按源码顺序执行，单块最多 64 步、数组最多 64 项、结果最多 1 MiB，对象最多 32 个唯一字段。未支持的语句仍拒绝整份规格，不执行任意回调源码。

| 读取形态 | 支持与语义 |
| --- | --- |
| `seen.filter(r=>r.kind==='A')` | 参数本身或静态字段与静态标量做 `===/!==`；`field != null` 同时排除 null 和字段缺失。 |
| `seen.map(r=>({id:r.id,kind:String(r.kind)}))` | 静态对象字段、参数路径和标量 String 转换；对象中省略 undefined 字段。 |
| `selected[selected.length - 1]` | 仅同集合长度减 1；空集合返回 undefined，继续读其字段失败。不同集合下标、其他动态计算不支持。 |
| 映射的 undefined 与 null | 原始类型用于后续 filter/map 和下标断言；数组 JSON 日志仍按 JS 规则将 undefined 序列化为 null，不能据此把它当成 null。 |
| 数组断言 | deep.equal 支持静态对象数组并比较顺序；have.members 仅支持标量和重复次数；include/contain 比较完整成员。 |
| 同块嵌套命令 | 后续动作产生新请求时，已准备日志和断言仍检查块开始时的快照；另一独立 then 才取得新增请求。同步断言失败阻止排队任务。 |

Chrome 与 Firefox 的 8 条夹具分别验证 4 条通过和 4 条预期失败：覆盖过滤、对象投影、同集合末项、重复成员、undefined/null、空历史、嵌套命令引发的新请求和失败后取消任务。解析拒绝测试覆盖副作用、跨集合长度、重复对象字段、遮蔽 String、非静态谓词、超限和不完整语句。核心完整检查 **88 通过、3 项需外部环境的测试跳过**；桌面 **19 通过、3 项历史测试跳过**；前端与 AI **17 项通过**。最后补充的 undefined 数组相等和对象 members 拒绝场景另用请求相关检查验证。

整份历史规格预检仍为 **23/50 份、123 条**，本批新增的是已验证的读取能力，没有新增整份兼容规格。首页 R11 仍被动态 Number/响应工厂阻塞；R16/R18 的请求回调直接 push 对象、R14 的外层计数快照等也需后续补齐，不能只放行集合读取就声称原脚本已执行。默认 Rust 与生成草案的能力范围保持原来的静态公共 API。

原 105 条业务回归已复现 **104 通过、1 条原有 NN2 失败、92 次任务成功**，其第 51 行的失败原因仍为 bodyText 实际长度 6、期望 0。第一批新增 18 条再次实跑 **6 通过、12 条预期缺陷取证失败、6 次任务成功**；D2 仍在第 55 行核验出 false 与 true，D3 仍在第 61 行报告 SyntaxError。请求相关的最终检查 **5 项通过**，含补充的 undefined 数组相等与对象 members 拒绝场景。前端构建和桌面调试版构建均成功，差异空白检查通过。

本批代码分别在 `core/src/spec/callback/history.rs` 编译受限读取、`core/src/runner/request_values.rs` 保留运行时值的类型和顺序。证据目录为 `/tmp/ttt-v5-history-WfD5Nl/`，包含核心/桌面/前端检查、请求夹具、两种模式预检和原始业务回归结果；前期适配记录还保留于 `/tmp/ttt-v5-request-*`。这些验证采用手动运行，不增加测试轮次和 AI 探索。

## 复用本机 Cypress

官方模式使用原项目的磁盘规格、配置和插件，支持整批或整规格运行、停止和导出报告。报告分别显示规格编译中断与实际用例失败。

优先使用测试项目已安装的 Cypress npm 包，也会尝试查找全局安装。需已有版本匹配的 Cypress 二进制；不会自动安装或下载。如果从 macOS Finder 启动，应用可能找不到由 nvm 配置的全局包，可在启动应用时设置 `TTT_CYPRESS_MODULE` 指向 Cypress npm 包目录（相对路径以测试项目根目录为准）。

官方模式不支持单步、单用例重跑、暂停、会话覆盖、保留 ttt 的被测 WebView 或 ttt 的证书开关。轮后 AI 可复盘报告和提出候选用例；页面实时观察与准确重放仍需另外验证。桌面规格列表使用可静态读取的 `specPattern` 或默认目录，不能枚举任意动态模式。

## 后续接入边界

自带 Cypress 还需修改 Mac/Windows 运行资源准备、平台与架构检查、缓存验证、二进制分发和原生烟测。若追求现有 runner 的能力等价，还需解决逐步运行、命令边界暂停和继续、保留浏览器以调整 DOM、会话覆盖与原项目导入、动态规格的流程文档。官方 Module API 没有与当前 `pause_run/resume_run/Until` 相同的宿主接口。

以上工作量属于工程规划判断：新增有明确能力边界的后端为中等改动，追求全部现有功能等价则为较大的架构改动；不能仅凭文件数给出准确工期。

## 依赖

依据官方 npm registry 查询，当前版本为 `cypress@16.6.0`：

- 项目直接依赖可仅新增 `cypress`。当前打包只复制 production node_modules，因此不能照搬普通测试项目的 `--save-dev` 而不改资源准备。
- npm 包展开大小为 **3,957,441 bytes / 3.774 MiB**，不包含完整桌面二进制。
- Cypress 自己声明 **38 个直接依赖**，这些再有传递依赖：`tmp`, `arch`, `chalk`, `dayjs`, `debug`, `execa`, `yauzl`, `buffer`, `listr2`, `lodash`, `ospath`, `ci-info`, `process`, `bluebird`, `cachedir`, `fs-extra`, `minimist`, `blob-util`, `commander`, `tree-kill`, `untildify`, `@types/tmp`, `cli-table3`, `executable`, `common-tags`, `log-symbols`, `pretty-bytes`, `@cypress/xvfb`, `@types/sizzle`, `eventemitter2`, `proxy-from-env`, `supports-color`, `@cypress/request`, `request-progress`, `systeminformation`, `is-installed-globally`, `chrome-remote-interface`, `@types/sinonjs__fake-timers`。
- 额外需要匹配平台的 Cypress 桌面程序。Electron/Chromium 等资源已由该程序携带，不需要再把 `electron`、`playwright`、`puppeteer` 添加为项目直接依赖。
- 最新官方文档标记 Electron 测试浏览器为 deprecated；应优先使用已安装的 Chrome/Firefox。Cypress 本体仍需要其桌面运行资源，不能因此删除其 Electron，也不能用 Tauri WebView 直接替代。
- 本机既有全局 `cypress@16.3.0` npm 目录（含依赖）占磁盘约 **29 MiB**，仅用于估算参考；不是 16.6.0 新安装结果。新后端 npm 模块/依赖增量可先预算约 **20–40 MiB**，实际共享/去重结果需锁定版本并构建后测量。

## 实测基线与官方二进制元数据

单位 MiB = 1,048,576 bytes。

现有文件：

- `target/release/bundle/dmg/ttt_0.1.0_aarch64.dmg`：**230,040,445 bytes = 219.4 MiB**。
- `target/release/bundle/macos/ttt.app`：`du -sh` 约 **368 MiB** 磁盘分配量。
- `target/app-runtime`：约 **344 MiB**；其中 Node bin 约 106 MiB、Python 约 66 MiB、node_modules 约 171 MiB。

官方 16.6.0 ZIP：通过 HEAD 获取文件长度，并仅用 HTTP Range 读取 ZIP 尾部/中央目录统计展开大小。未下载整个 ZIP，也未安装。中央目录大小是文件内容字节总和，不等于目标文件系统的实际分配量，也不包含运行时缓存、截图、视频。

| 平台 | 官方 ZIP bytes | ZIP MiB | 展开内容 MiB | 非目录文件数 |
| --- | ---: | ---: | ---: | ---: |
| macOS arm64 | 209,273,733 | 199.6 | 475.9 | 43,753 |
| Windows x64 | 244,212,104 | 232.9 | 621.5 | 22,363 |
| macOS x64 | 213,326,301 | 203.4 | 513.4 | 20,182 |

原始展开字节分别为 498,978,847、651,739,319、538,367,842。各平台中央目录读取量约 7.4、4.0、3.4 MiB；这些是归档元数据统计，不是新应用最终尺寸验证。

## 分发方案与初步预算（估算，非构建实测）

### 离线完整内置

- Mac arm64 新 DMG 可先预算约 **410–480 MiB**，相比现有 219.4 MiB 约增加 **190–260 MiB**。DMG 压缩与 ZIP 压缩并不相同，不能简单宣称最终等于两者相加。
- Mac arm64 安装目录可先预算约 **0.85–1.1 GiB**；实际磁盘分配受数万小文件、签名、共享依赖和文件系统块大小影响。
- Windows NSIS 包增量可先预算约 **200–280 MiB**，安装目录增量约 **650–800 MiB**。当前工作区没有可实测的 Windows 安装 EXE，因此不能给出可信的 Windows 最终总大小。
- 每个安装包只内置对应平台/架构，不能一次塞入三个版本，也不能把 macOS 资源重命名当作 Windows 资源。

### 首次使用时安装引擎 / 已有缓存复用

- 主安装包只带 npm 启动器/适配代码，增量先预算约 **5–20 MiB**，实际待构建；也可以使用已有且版本匹配的本地引擎路径。
- 用户首次选择官方引擎时需明确确认下载；Mac arm64 下载约 200 MiB、Windows x64 约 233 MiB，随后展开到独立用户缓存。总磁盘占用并不会因此消失，只是从安装目录转为缓存目录。
- 要实现版本校验、可信来源、原子安装、取消/失败恢复、升级兼容与清理；不能仅执行 `npm install` 或静默启动下载。
- 普通版可继续使用现有 runner；完整离线版可另行分发。第一期也可只支持用户已有引擎，先验证执行后端，不急于增加下载器。

## 兼容边界

官方当前要求 Node `^22.0.0 || ^24.0.0 || >=26.0.0`，已有 Node 22.20 满足 npm 包要求。但 OS 要求为 **macOS 13.5+**、**Windows 11 x64**（以及 Windows Server 2019/2022/2025），与本项目 macOS 12+/Windows 10 的原有范围不同。

保留两种引擎可以保留旧平台的快速 runner，官方模式另作能力门禁；若希望旧平台也使用官方 Cypress，需要单独选定仍兼容的版本并评估维护风险，不能直接默认最新版全部可用。

## 主要来源

- npm 官方 metadata：https://registry.npmjs.org/cypress/16.6.0
- 官方平台版本元数据：https://download.cypress.io/desktop.json
- 安装/系统要求：https://docs.cypress.io/app/get-started/install-cypress
- Module API（`cypress.run`）：https://docs.cypress.io/app/references/module-api
- 两阶段安装、缓存和 `CYPRESS_RUN_BINARY`：https://docs.cypress.io/app/references/advanced-installation
- Mac arm64 ZIP：https://cdn.cypress.io/desktop/16.6.0/darwin-arm64/cypress.zip
- Windows x64 ZIP：https://cdn.cypress.io/desktop/16.6.0/win32-x64/cypress.zip
- Mac x64 ZIP：https://cdn.cypress.io/desktop/16.6.0/darwin-x64/cypress.zip
- 本地依据：`package.json`、`scripts/runtime-resources.mjs`、`src-tauri/tauri.conf.json`、`core/src/runner.rs`、`src-tauri/src/control.rs`、`ai/ttt-report.mjs`。

## 尚未验证

官方后端已在 macOS 用本机 Cypress 16.3.0 验证，覆盖原规格、项目插件、重试、编译中断、保存报告和停止。尚未重建 DMG/NSIS、测量依赖增量或做 Windows 原生验收。体积区间仍是估算，应在选定版本与分发方案后重新测量。
