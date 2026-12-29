# 官方 Cypress 接入：改动、依赖与体积评估

## 桌面运行器选择

| 运行器 | 适用场景 | 首页和登录 50 份原始规格的执行预检 |
| --- | --- | --- |
| Rust（默认） | 项目 API、生成用例、会话覆盖，不加载项目插件 | 登录 R4、R9，2 份共 11 条 |
| Rust + Node | 可信磁盘规格，支持任务、动态响应工厂、请求投影与集合计算、局部 let/each、纯辅助回调、条件点击与嵌套队列 | 登录 14/22 份，首页 15/28 份；合计 **29/50 份、164 条** |
| 官方 Cypress | 复杂拦截、动态 DOM 运算、其他 JavaScript 回调及插件 | 由官方运行器编译和执行，不使用 Rust 预检 |

## V5 完成验收（2026-12-29）

V5 路线的数组与请求计算、动态响应工厂、受限局部控制流及辅助回调已完成。可信磁盘规格的整份预检从 V3/V4 的 **21/50 份、105 条**，经前三批的 23/50 份、123 条，提升至 **29/50 份、164 条**（58%）。登录 14/22 份、首页 15/28 份；默认 Rust 仍为 2/50 份、11 条。下面各批保留阶段历史；当前能力与剩余范围以本节和 runner-api 最终 V5 段为准。预检兼容率不等于业务通过率或 Cypress API 覆盖率。

| 完成内容 | 执行与限制 |
| --- | --- |
| 动态请求响应 | 十进制 Number、安全整数算术、动态长度 Array.from 与纯对象工厂；纯 const 和最终 req.reply。0..1000 项、1 MiB，状态码 200..599，延迟 0..300000 ms。fetch/XHR 与原生资源使用共同子集，原生延迟通过队列兑现。 |
| 局部集合计算 | let/each/forEach、局部字面量数组 push、短路与条件表达式、受限 if 断言、跨请求快照下标；保留顺序、重复值和 undefined/null 类型区别。固定日期前缀正则与既有空白归一化均编译为已知操作。 |
| 辅助函数与返回值 | 纯函数、局部箭头、参数回调、唯一命令链参数；辅助回调读取调用处词法静态值。同步 return 仅末条完整 JSON 或 undefined，不能混任务或把节点转成 null。 |
| 完整预检与失败边界 | 所有分支先编译；固定 AST 解释器不执行用户源码。限制表达式、任务、深度、总步数和大小。同步断言全部通过才派发任务，失败保留原始行号和真实结果。 |

新增整份兼容：**首页 R1、R2、R11、R14、R16、R18，共 41 条**。R12 已越过辅助回调，仍被第 42 行动态存储写入阻塞；R19 仍涉及参数化原生点击与存储混读，不能按已解析前半段计为兼容。

业务回归使用未修改的磁盘原脚本、Chrome、本地 Vue 服务和两个启动接口固定响应，均为 manual 模式，不创建轮次、探索或候选用例。启动接口 `/xhhp-api/public/systemInfoConfig` 和 `/xhhp-api/public/systemDateTime` 返回 HTTP 200、业务码 200，data 分别为字符串 `"{}"` 和 `"2026-12-04 10:00:00"`；其余未模拟 API 返回本地 404，不代理到外部服务。任务以 passed 完成事件计数，running 与 passed 不重复统计。日志里的首屏计数初值、空文本或“是否包含”为 false，不自动等于业务验证通过；只依据实际断言判断。

| 原始业务回归 | 用例数 | 通过 | 保留失败 | 成功任务 |
| --- | ---: | ---: | ---: | ---: |
| 原 V3/V4 的 21 份规格 | 105 | 104 | 1 | 92 |
| 本次新增的 6 份 V5 规格 | 41 | 41 | 0 | 54 |
| 第一批 V5 的 R9 与缺陷取证规格 | 18 | 6 | 12 | 6 |
| **合计 29 份** | **164** | **151** | **13** | **152** |

13 条失败均保留原脚本预期和原始源码行：登录 NN2 在第 51 行要求正文长度为 0，实际为 6；首页缺陷取证的 D1..D12 中，11 条是业务断言失败，D3 为第 61 行访问时的页面 SyntaxError。未删断言、修改业务原脚本或把失败计为通过。三批验收分别使用 `rust_node_login_history`、`rust_node_v5_completed_history` 和 `rust_node_v5_history`，断言各批的通过、失败和任务数；预期失败清单也接受核验。

| 最终工程验证 | 结果 |
| --- | --- |
| 核心完整检查 | 96 通过、0 失败、3 忽略；最后补充的局部数组所有权、词法展开和类型边界另由最新专项覆盖。 |
| 最新 V5 / 解析器 / 请求专项 | 分别 3 / 46 / 9 项通过；解析器另有 1 项忽略。V5 浏览器夹具在 Chrome、Firefox 核验通过路径与预期失败路径。 |
| 桌面检查 | 19 通过、0 失败、4 忽略；三批依赖业务服务的历史验收已分别单独实跑。 |
| 前端与 AI 全量 | 290 项中 288 通过、2 项浏览器测试在 30 秒时超时取消，0 项断言失败；随后将这两项所在文件独立串行重跑，9/9 通过。全量及重跑结果分别保存，不把初次全量记为全绿。 |
| 构建与静态检查 | 前端生产构建、最终桌面调试构建、固定解释器 JS 语法检查、git diff --check 均通过；未重建 DMG/NSIS。 |

最终证据目录：`/var/folders/h8/dtbkkh1x64593k2mxxl_y1wm0000gn/T/ttt-v5-complete-xw7ek0z7/`。入口 `README.md` 提供文件说明和复跑命令，`summary.json` 保存三批合计及逐条失败，三组 `*-history-final.json` / `.log` 保存原始结果与任务事件，`checksums.sha256` 核验归档文件。临时业务服务已关闭。该目录位于系统临时目录，长期保留时应连同工程验收文档一起归档。

| 后续版本 | 剩余范围 |
| --- | --- |
| V6 | 动态存储与窗口回调、事件 on、Vue 实例、跨请求状态写入、混合输入/点击和复杂 Cypress 运行时。示例：首页 R12/R28 存储、R13/R23 事件、R5/R24/R25 Vue、R6/R20 状态化响应、R19/R26/R27 混合动作。 |
| V7 | 剩余 **21 份**规格的整份适配与回归、更多浏览器证据、稳定重放和逐条终态核验。无法完整编译的规格保留阻塞原因，不能切掉失败步骤。 |

默认 Rust、生成草案、AI 探索后的生成范围继续受公开 manifest 限制；新增能力只属于用户显式选择的可信磁盘 Rust + Node。未实现任意 JavaScript、任意正则或完整 Cypress 插件运行时。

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
| V5 后续批次（已完成） | 本行是第一批时的计划；请求计算、Number、动态 Array.from、let/each 和辅助回调现已完成，见顶部 V5 完成验收。 |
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

## V5 第三批：请求开始时的采集投影（2026-12-29）

本批补齐 `seen.push({c:String(req.query.current),s:String(req.query.size)})`、query/body 混合字段对象、`seen.push(String(req.query.current))` 和 `let q=null` 后的最新对象赋值。解析器将字段、路径和转换编译为读取计划；不会把回调源码交给浏览器执行。条件只筛选变量更新，不改变 `.all` 总数；没有 reply 的投影回调仍监听真实响应。原始历史数组现在也可直接 deep.equal，have.members 仍限标量并保留重复次数。

| 边界 | 行为 |
| --- | --- |
| 字段与路径 | 对象最多 32 个唯一字段，点分路径最多 32 段，只读同一请求的 query/body。禁止动态键、任意函数、原型路径和同变量重复绑定。 |
| 类型与缺失 | 对象省略缺失的末级字段，保留 null、false、0 和空串；缺失或为 null 的中间路径使读取失败。最新对象整体替换旧对象。 |
| String 标量历史 | 支持字符串、安全整数、布尔值、null 和缺失末级字段；末级缺失转为文字 undefined。JSON 的 1.0、1e3、-0.0 分别转为文字 1、1000、0；数组、对象、非整数数值和不安全整数不转换。原始单字段应放入对象，不直接 push。 |
| 大小与数量 | 历史最多 64 条、合计 1 MiB；重复投影大字段仍按输出大小计入上限，不截断。请求体需可同步读取。 |
| 模式 | 仅可信磁盘规格的 Rust + Node；默认 Rust 和生成草案的公共 manifest 未扩大。 |

整份规格预检仍是 **23/50 份、123 条**。首页 R16 已从第 70 行请求采集阻塞推进到第 93 行的 `if (last)` 条件断言；首页 R18 从第 58 行对象采集推进到第 102 行的 `q && q.name ? q.name.length : 0` 日志表达式。两份规格仍需完整解析后才能运行，不能把越过首个阻塞当作整份兼容。下一批仍需处理受限条件读取/断言、请求参数计算和响应工厂；Number、动态 Array.from 长度、let/each 和辅助回调也未完成。

Chrome / Firefox 的六条夹具分别验证四条通过和两条预期失败：覆盖同请求 query/body 投影、条件历史与总命中数、标量顺序、最新对象替换、真实响应监听、错误路径与失败后取消任务。单元检查覆盖 null/undefined、false/0/空串、重复查询键、String 的安全整数与数字表示、64 条和 1 MiB 上限；解析拒绝检查覆盖副作用、动态键、重复字段、遮蔽 String、原型路径和不完整回调。

核心完整检查 **92 通过、3 项外部环境测试跳过**；最终请求专项 **9 项通过**；桌面 **19 通过、3 项历史测试跳过**；前端与 AI 相关 **17 项通过**。前端生产构建、桌面调试版构建和差异空白检查通过。原 105 条业务回归仍是 **104 通过、1 条原有 NN2 失败、92 次任务成功**，失败保留第 51 行的 bodyText 实际长度 6、期望 0；V5 第一批新增 18 条仍是 **6 通过、12 条预期缺陷取证失败、6 次任务成功**，D2 仍实际 false、期望 true，D3 仍报告页面 SyntaxError。

证据目录：`/tmp/ttt-v5-capture-EGolkL/`。`core.log`、`request.log`、`parser.log`、`desktop.log`、`frontend.log` 记录检查；`inventory.log` / `default.log` 记录两种模式预检；`history.json` / `.log` 与 `v5.json` / `.log` 保存原始业务结果和任务事件；`build.log` / `desktop-build.log` 保存构建结果。业务原脚本未改写，运行使用 manual:true，不增加轮次或 AI 探索。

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
