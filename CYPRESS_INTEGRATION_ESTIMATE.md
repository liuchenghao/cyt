# 官方 Cypress 接入：改动、依赖与体积评估

## 桌面运行器选择

| 运行器 | 适用场景 | 首页和登录 50 份原始规格的执行预检 |
| --- | --- | --- |
| Rust（默认） | 项目 API、生成用例、会话覆盖，不加载项目插件 | 登录 R4、R9，2 份共 11 条 |
| Rust + Node | 可信项目的磁盘规格，支持项目 `cy.task`、受限的 `req.reply`、DOM 采集、条件点击与嵌套队列 | 登录 R2、R4、R6、R7、R9、R13–R20、R14b，首页 R4、R7、R8、R10、R17、R21、R22，21 份共 105 条 |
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
