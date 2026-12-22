# 官方 Cypress 接入：改动、依赖与体积评估

## 结论

建议保留现有静态/WebView runner，新增可选的“官方 Cypress”执行后端。第一期覆盖整批/整规格执行、真实失败结果、取消、报告和明确的引擎能力提示；不要把官方 Module API 当作现有逐命令暂停、单步、被测 WebView 页面调整和内存覆盖接口的等价替代。

这是方案评估，不是实现交付。没有安装依赖、修改 lockfile、下载完整 Cypress 二进制、重建安装包、上传源码或触发 CI。

## 需要改动的边界

1. 运行页增加引擎选择及能力说明；官方模式不经过当前 Rust 静态规格解析器决定是否可运行。
2. 新增独立 Node 执行进程，调用 `cypress.run()`，与现有模型/反馈服务隔离，限制任务并发和只终止本任务拥有的进程。
3. 接入 Tauri/JSONL 命令、运行状态和结果适配；区分 Cypress 启动失败、规格编译失败、真实用例失败和用户停止，不能补写通过。
4. 复用 `ai/ttt-report.mjs` 的结果转换/报告逻辑，按需增加自定义 reporter/事件适配；不需要为第一版另引入报告框架。
5. 处理项目选择、原配置和支持文件/插件加载，明确源码执行审批及项目写入边界。Cypress 会执行项目 JS/配置，不能套用原来的“仅静态读取”安全说明。
6. 修改 Mac/Windows 运行资源准备、平台/架构检查、缓存验证、二进制分发和原生烟测。

完整替换还涉及逐步运行、命令边界暂停/继续、保留浏览器后的 DOM 调整、覆盖源码与原项目导入/插件解析，以及动态规格的流程文档生成。官方 Module API 没有与当前 `pause_run/resume_run/Until` 相同的宿主接口，不宜承诺原功能全等价。任意 JS 动态生成的用例也不能继续用静态解析结果伪装为完整流程。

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

没有运行官方后端、没有新依赖锁定/去重结果、没有新 DMG/NSIS 体积、没有该方案的 Windows 原生验收。这里的区间不能作为交付承诺，必须在选定版本与分发方案后重新测量。
