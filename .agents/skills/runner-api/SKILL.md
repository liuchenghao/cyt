---
name: runner-api
description: 查询 ttt Rust 运行器可执行的静态命令、参数、断言对象和浏览器限制，判断测试点能否自动化。
---

# 项目 API 规范

以宿主注入的 `runnerApi` 为准；独立使用时读 [api.json](references/api.json)。这是项目支持范围，不从 Cypress 文档、历史脚本或配置包推断更多支持。

每条 `cy` 链从 `none` 开始。按 `from` 检查前置对象，按 `yields` 推进，`same` 保留对象。`args` 是位置参数，`min` 缺省时全部必填，`options` 只能作为末尾对象。断言表中数值是断言名之后的参数数量；先按对象查，再查特殊限制。未指定浏览器时只生成通用能力。

命令的 `note` 中有按参数变化的返回值，优先于默认 `yields`。例如 `its('length')` 返回 `number`；`invoke('text')`、`invoke('val')` 和 `invoke('attr', name)` 读值，`invoke('val', value)` 写值后保留元素。`should` 和 `and` 只传属性名时，`have.attr` 返回文本，`not.have.attr` 返回 `undefined`；附加期望值（包括 `''`）时保留元素。按 `assertionAliases` 归一化断言名后再查对应对象的断言表。

缺少等价 API 时，在摘要保留「待支持：测试点、原预期、缺少的 API 或浏览器能力」，与缺少业务证据的「待确认」分开。不要把 mock、页面打开或脚本可解析当作业务验证。
