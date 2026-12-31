# Windows EXE 构建

参考 `llens` 的 Windows 原生构建、NSIS 当前用户安装和隐藏子进程方式；本项目仍使用 vanilla JavaScript + Tauri，未引入 Vue/ECharts，也未修改 `llens`。

## 本机 Windows 构建

需要 Windows 10/11 x64、Rust MSVC 工具链、Visual Studio Build Tools 的“使用 C++ 的桌面开发”和 Windows SDK、官方 Node.js 22.19+（22.x）。文档解析及 PNG/XMind 生成使用 Node 生产依赖，不需要 Python、pip、Office 或 LibreOffice。运行验证需要桌面会话及 Microsoft WebView2 Runtime。

```powershell
npm ci
npm run build:windows
npm run test:windows
```

`build:windows` 在启动 Tauri 前检查锁文件中的必需依赖（包含构建用的开发依赖）。缺失、元数据损坏或版本不符时，自动执行
`npm ci --include=dev --include=optional --install-strategy=hoisted`，按锁文件重建安装目录，复查通过后再打包；依赖齐全时跳过安装。
同步安装可能需要网络，使用启动构建的 Node/npm，不依赖尚未安装的项目内 `npm` 包。安装失败立即停止并显示 npm 原始输出；依赖声明与锁文件不一致时也会停止，不自动改写锁文件。

安装包输出：

```text
target/x86_64-pc-windows-msvc/release/bundle/nsis/*.exe
```

安装包使用简体中文/英文、当前用户安装，内置 Node、npm CLI、Pi SDK、文档解析与渲染模块、Skills 和示例。缺少 WebView2 时安装器使用内置 bootstrapper 在线安装，因此首次安装可能需要网络。包未做 Windows 代码签名，SmartScreen 可能警告。

准备运行资源时，会用内置 Node 实际启动 Pi 协议，保持 stdin 打开直到设置和分页日志已回复且进程仍存活，最后才主动关闭输入；仅在 EOF 后回复的进程也会阻止打包。使用临时用户目录，不读取真实凭据，也不请求模型。Pi 服务按需启动，查看日志无需配置 API Key；模型生成仍需要有效的模型配置。

小窗口布局覆盖 640×480 和高 DPI 场景：浏览器/证书与运行操作分组，统计卡片在窄屏紧凑显示；日志区保留最小高度，内容过高时可滚动。路径入口使用真实文件身份比较，避免安装别名、中文/空格路径导致协议静默跳过；输出通道关闭后的下一次请求会重建服务，不自动重放失败请求。

修改源码不会更新已安装的旧 EXE。请在 Windows 工作区重新执行上面的构建与验证命令，再安装新生成的完整安装包。

不要只拷贝编译目录中的 `ttt.exe`：它需要旁边的 `runtime/`。`test:windows` 会把 EXE 和运行资源复制到临时目录，使用临时用户/设置目录和只含系统目录的 PATH，验证页面探测、两份不同拦截的用例、真实报告、实际 SDK + 本地 mock SSE、PNG/XMind 和脱敏日志；不会运行真实远端业务、修改原规格或自动应用反馈修复。

### 准备资源时报缺少 `node_modules/lie` 等依赖

此错误发生在复制 Node 运行依赖时，尚未开始 Rust 编译。`lie` 是
`mammoth → jszip → lie → immediate` 文档解析依赖链的一部分，Windows 也需要，不能跳过。
日志说明本地安装目录与锁文件不完整对应；仅凭该日志无法区分未重装依赖、安装中断或安装布局变化。
同步最新的 `package.json` 和 `scripts/ensure-build-dependencies.mjs` 后，`npm run build:windows` 会先自动检查并恢复依赖。也可在当前 Windows 项目根目录手动执行：

```powershell
npm ci --include=dev --include=optional --install-strategy=hoisted
npm ls mammoth jszip lie immediate
npm run build:windows
```

`npm ci` 按现有 `package-lock.json` 重建 `node_modules`；保留锁文件，不必将 `lie` 单独加为直接依赖。
若安装命令失败，先处理 npm 返回的下载、权限或文件占用错误，再重新构建。
不要从 macOS 或其他平台复制 `node_modules`，PNG 渲染等依赖包含平台原生模块。
准备脚本会在替换暂存资源前汇总所有缺失或损坏的运行依赖；其他平台未安装的可选依赖仍可跳过。

## 开发调试与 Rust 单测

日常开发无需先复制安装包的 Node 运行资源。在项目根目录运行：

```powershell
npm run check:rust
npm run test:rust
npm run dev:desktop
```

开发配置只清空 `bundle.resources`，源码模式仍使用工作区和 PATH 中的 Node。Rust 入口在子进程中合并该设置，保留其他配置、不改父进程环境，不接受 release/profile 参数。直接 Cargo 不会执行资源准备步骤；如果报 `resource path ../target/app-runtime doesn't exist`，请使用上述开发入口，而不是创建空目录。正式 EXE 继续使用 `build:windows`，仍要求准备并验证完整 Windows 运行资源；开发配置不能用于交付。

## 反馈方案无法应用或 Cypress 安装入口不可用

旧版反馈采集要求每个源码文件不超过 500 行，会拒绝项目现有的运行器和 Rust 模块。新版保留每文件 128 KiB、总计 1 MiB 的大小限制，取消行数上限；旧失败记录保留，选择对应反馈后点击“立即使用 AI 处理”可重新生成。

源码应用按钮会显示禁用原因。安装版需要先选择可信源码项目，并针对该项目生成方案；确认应用后，还需重新构建和安装。仅应用样式到本机则单独检查 CSS 校验和及当前安装版基线，不要求整个方案的源码项目身份一致，也不应用方案内的 JavaScript/Rust 修改。CSS 基线不一致时会明确提示重新生成。

应用、样式和回滚按钮与方案标题同行，折叠时也可操作。已回滚方案可以再次确认应用，复用原有文件与备份；仍检查当前源码和安装版 CSS 基线，后续用户修改不会被覆盖。

`Stale frontend source; refusing to overwrite user edits` 表示方案生成后有源码文件变化，即使方案已回滚，也须按当前源码重新生成。新版会列出变化的文件，并提供“按当前源码重新生成”；它只对关联的待处理反馈生成新方案，审阅确认后再应用。旧版可勾选关联反馈，点击“立即使用 AI 处理”完成同一流程。

样式方案不做 CSS 语法、规则或行数校验，支持 `@import`、`url()`、超过 500 行或清空样式。界面显示“样式无需验证”；源码路径、存储大小、原文校验和与备份检查继续用于应用和回滚。若新任务仍报 `<=500 lines`，说明正在使用旧 AI 模块；前端刷新不会重载 Node 服务，请完整重启源码桌面应用，或重建并安装新版安装包后再处理反馈。

缺少 Cypress 时，实际“安装 Cypress”按钮位于底部提示旁，状态区在小窗口滚动时保持可见。安装使用软件自带 Node/npm，失败后按钮恢复可重试；Cypress 的 Windows `\\?\` 入口通过 Node 引导加载，保留原文件身份、命令参数和项目工作目录。安装完成后再点击“运行”。

## Pi 服务仍退出时先诊断

请先在 Windows 工作区运行，不必为了取得诊断结果先重建 EXE：

```powershell
npm run diagnose:ai
# 已安装的应用：指定正在使用的 EXE 旁边的 runtime 目录
npm run diagnose:ai -- --runtime "你的安装目录/runtime"
# cargo run / tauri dev 使用源码资源时
npm run diagnose:ai -- --source
```

默认检查 `target/app-runtime`。`runtime-relative`：使用普通资源目录作工作目录，只把 `ai/service.mjs` 相对入口交给 Node，匹配资源准备脚本和桌面宿主新命令；之后保留 `normal` 普通绝对入口与 `namespaced` 原始扩展绝对入口作为对照。总 `ok` 只表示 `runtime-relative` 启动形式通过：它必须取得设置和日志、在 stdin 仍打开时保持存活，主动关闭输入后正常退出。旧 `namespaced` 项失败仍会显示，不要求修改 Node 去支持这一已知不兼容的命令行入口。

每项输出实际入口/工作目录形式、退出码、受限错误类别、首次协议回复及总耗时；首次启动最多等待 30 秒，不自动重试。另包含实际 Node 版本、service SHA256 与工作区一致性、白名单内的缺失模块名。探针使用临时用户目录，不请求模型，不导出原始 stdout/stderr、用户配置、反馈文本、API Key 或环境变量值；只报告 Node override/注入变量是否存在。

诊断成功仅证明指定资源可启动，不证明当前运行的 EXE 使用了它，也不证明真实用户配置和完整业务运行可用。如果仍失败，请保留 JSON 的 `tests`、`nodeVersion`、`matchesSource`，不要删除用户数据或 lockfile、不要通过重复提交反馈试错。

宿主现在为 Pi 的三个 stdio 通道提供自己的管道，并持续读取 stderr，但最多在内存中保留 8 KiB 分类窗口，不写出原始错误内容；失败时区分启动/运行阶段、真实退出状态与仅输出通道关闭。启动初始化写入失败会清理本次创建的子进程；不会自动重放可能已有副作用的请求。Windows smoke 不再给 GUI 主程序提供控制台管道，避免验证只在有可继承 stderr 时才成功。

用户此前的 Windows 准备日志在 Node 探针把当前工作目录也转换成 `\\?\` 扩展形式时失败；诊断程序现与真实准备流程一致，使用普通资源目录作工作目录，并传相对入口。宿主也使用相对入口。尚未确认 Node 的扩展路径主入口加载差异是否是桌面报错的完整根因；普通入口首次超时仍需依据耗时结果判断。代码参数回归、持久协议和安装目录别名已在本机验证。

先运行新的源码诊断；通过后执行 `npm run build:windows` 和 `npm run test:windows`，关闭旧应用后重装完整包。JS 诊断成功不代表已安装的旧 EXE 自动改为相对入口。

## 报告生成报 `EISDIR: lstat 'C:'`

运行页显示 `产物生成失败：第 1 轮：EISDIR: illegal operation on a directory, lstat 'C:'` 时，先将它与测试用例失败区分：内置示例的 `missing.cy.js` 故意查找不存在的控件，应保留失败；报告生成异常不应改变测试计数。

Rust 在 Windows 返回的规范项目路径通常为 `\\?\C:\...`。Node 22.20 的 JavaScript `fs.realpathSync` 对这种扩展路径可能把根目录探测变成 `C:`，触发同样的 EISDIR；参见 [Node #60435](https://github.com/nodejs/node/issues/60435) 和[根目录探测修复说明](https://github.com/nodejs/node/pull/65378)。AI 服务的项目/读取路径、Skill 发现、保存目录和启动目录现在统一使用 `fs.realpathSync.native`，不删除扩展前缀、不绕过目录、权限或符号链接检查，也不忽略报告错误。

本机回归通过模拟此 Windows 根目录故障，验证真实 `ReportStore → projectRoot` 导出链仍生成 MD/HTML，保留 5 通过 / 1 失败和原始失败原因。它不是 Windows 原生验收。`test:windows` 已改为使用中文/空格项目目录，并将 `open_project` 返回的扩展路径原样交给运行及报告链，防止只测试普通路径而遗漏问题。

同步最新源码后，在 Windows 重新执行 `npm run build:windows` 和 `npm run test:windows`，关闭旧应用并安装新生成的完整包。已有安装包的运行资源不会自动改变。如果新版仍报错，请保留“产物生成失败”的完整文本以及所用 Node 版本；不要改业务断言或删除失败用例来排查报告问题。

## 手动 CI

`.github/workflows/windows.yml` 参考 `llens` 父目录的 Windows workflow，但仅保留 `workflow_dispatch`，不响应 push/tag、不发布 Release、仓库权限仅 `contents: read`。只有构建和原生验证都通过，才上传 `ttt-windows-x64` 安装包 artifact（保留 7 天）。

使用它必须先由用户授权提交/推送源码，再在 GitHub Actions 手动运行 **Windows EXE (manual)**。当前本地新增文件不会自动出现在远端；助手不会擅自提交、推送或触发 CI。

## 平台边界与验证状态

- Windows 使用 WebView2 的结果回调和文档创建时注入，只替换本工具自己的拦截脚本，保留 Tauri 初始化脚本；异常、窗口关闭和超时不能算成功。
- 浏览器发现覆盖 Program Files、Program Files (x86)、LOCALAPPDATA；停止只针对运行器持有的浏览器 PID，使用 `taskkill /T`，不终止用户普通浏览器。
- 安装资源定位为 EXE 同目录的 `runtime/`，采用 `USERPROFILE`、`node.exe`，隐藏后台控制台。用户反馈和操作日志仍保存在用户目录，Windows 权限继承其 NTFS ACL；应避免把私有目录设到共享盘。
- Windows 系统 WebView 默认严格校验证书；“忽略证书错误”暂不支持，开启时明确拒绝并建议 Chrome/Firefox，不静默放行。
- 安装版反馈方案可将与内置 CSS 基线匹配的样式写入用户本机覆盖并回滚；选定可信源码项目后可确认写入白名单 JS/Rust/runner 文件。JS/Rust 修改仍需原生重建并安装新版；原文、解析、哈希检查和人工确认门禁不放宽。
- 在 macOS 的隔离 Linux 容器中，已使用真实 LLVM 资源编译器完成 `cargo check --locked -p ttt --target x86_64-pc-windows-msvc`。这是 Windows 目标类型/资源检查，不是 EXE 链接、安装或 Windows 运行验证。
- 尚未在 Windows 原生环境执行 `build:windows` / `test:windows`，当前没有已验证的 Windows EXE。已有 macOS DMG 未被覆盖。
