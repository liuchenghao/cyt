# Windows EXE 构建

参考 `llens` 的 Windows 原生构建、NSIS 当前用户安装和隐藏子进程方式；本项目仍使用 vanilla JavaScript + Tauri，未引入 Vue/ECharts，也未修改 `llens`。

## 本机 Windows 构建

需要 Windows 10/11 x64、Rust MSVC 工具链、Visual Studio Build Tools 的“使用 C++ 的桌面开发”和 Windows SDK、官方 Node.js 22、完整的 x64 CPython 3.11+（含 pip）。生成资源时会下载固定的 Pillow 12.0.0。运行验证需要桌面会话及 Microsoft WebView2 Runtime。

```powershell
npm ci
npm run build:windows
npm run test:windows
```

安装包输出：

```text
target/x86_64-pc-windows-msvc/release/bundle/nsis/*.exe
```

安装包使用简体中文/英文、当前用户安装，内置 Node、Pi SDK、Skills、Python/Pillow 和示例。缺少 WebView2 时安装器使用内置 bootstrapper 在线安装，因此首次安装可能需要网络。包未做 Windows 代码签名，SmartScreen 可能警告。

不要只拷贝编译目录中的 `cypress-tauri.exe`：它需要旁边的 `runtime/`。`test:windows` 会把 EXE 和运行资源复制到临时目录，使用临时用户/设置目录和只含系统目录的 PATH，验证页面探测、两份不同拦截的用例、真实报告、实际 SDK + 本地 mock SSE、PNG/XMind 和脱敏日志；不会运行真实远端业务、修改原规格或自动应用反馈修复。

## 手动 CI

`.github/workflows/windows.yml` 参考 `llens` 父目录的 Windows workflow，但仅保留 `workflow_dispatch`，不响应 push/tag、不发布 Release、仓库权限仅 `contents: read`。只有构建和原生验证都通过，才上传 `cypress-tauri-windows-x64` 安装包 artifact（保留 7 天）。

使用它必须先由用户授权提交/推送源码，再在 GitHub Actions 手动运行 **Windows EXE (manual)**。当前本地新增文件不会自动出现在远端；助手不会擅自提交、推送或触发 CI。

## 平台边界与验证状态

- Windows 使用 WebView2 的结果回调和文档创建时注入，只替换本工具自己的拦截脚本，保留 Tauri 初始化脚本；异常、窗口关闭和超时不能算成功。
- 浏览器发现覆盖 Program Files、Program Files (x86)、LOCALAPPDATA；停止只针对运行器持有的浏览器 PID，使用 `taskkill /T`，不终止用户普通浏览器。
- 安装资源定位为 EXE 同目录的 `runtime/`，采用 `USERPROFILE`、`node.exe`、`python.exe`，隐藏后台控制台。用户反馈和操作日志仍保存在用户目录，Windows 权限继承其 NTFS ACL；应避免把私有目录设到共享盘。
- Windows 系统 WebView 默认严格校验证书；“忽略证书错误”暂不支持，开启时明确拒绝并建议 Chrome/Firefox，不静默放行。
- 安装版反馈修复仍只能生成和审阅方案，不能直接修改应用源码；原有路径、原文、解析和人工应用门禁不放宽。
- 在 macOS 的隔离 Linux 容器中，已使用真实 LLVM 资源编译器完成 `cargo check --locked -p cypress-tauri --target x86_64-pc-windows-msvc`。这是 Windows 目标类型/资源检查，不是 EXE 链接、安装或 Windows 运行验证。
- 尚未在 Windows 原生环境执行 `build:windows` / `test:windows`，当前没有已验证的 Windows EXE。已有 macOS DMG 未被覆盖。
