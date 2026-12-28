---
name: auto-generation
description: 将已评审测试点编写成 ttt 可运行的静态 Cypress 规格，适用于新建、调整和探索后的候选脚本。
---

# 自动化脚本编写

同一次请求核验多个字段，优先 `cy.wait('@save').as('saved')` 后用 `cy.get('@saved').its(...)` 分别断言，或用 `then(r => { expect(r.response.statusCode).to.eq(200); expect(r.response.body.ok).to.eq(true) })`。两种别名分开命名。页面异步变化用 `should` 断言块，禁止在块内操作页面。重复定位可保存元素别名，读取时重新查询。`cy.wrap` 只接收静态值，断言自造数据不能代替实际业务验证。

验证真实接口时，在 `visit` 或触发动作前注册两参数 `cy.intercept(method, url).as(name)`，每例或 `beforeEach` 重新注册。按证据用 `cy.wait('@name').its('response.statusCode').should('eq', 200)` 或 JSON 路径核验响应，再断言页面或持久化终态。一次等待消费一条记录，不能为读取同一次响应的不同字段重复等待或重复提交。三参数仅用于明确要求的模拟场景。

从选定证据获取入口、选择器、输入、前置状态和预期；逐点按 `runner-api` 选择可执行步骤。先准备数据或静态拦截，再触发动作，最后断言能区分成功与失败的实际终态。优先等待可观察状态；若需验证真实服务，不用拦截桩替代。

有重复文本时先定位容器再用 `contains(CSS, text)`。直接子项用 `children`，任意后代用 `find`；`closest` 从自身开始，`parents` 返回全部匹配祖先。精确计数用 `should('have.length', n)`，范围用 `its('length').should('be.gt', n)`。读属性后还要点击时，传入完整预期如 `should('have.attr', 'href', '/detail').click()`，或另起元素查询。模拟用户输入优先用 `clear().type(...)`；`invoke('val', value)` 写值不会自动触发事件。

交互前按业务标识定位到单个目标，不能用任意 `first()` 消除歧义。普通点击由运行器等待可操作；验证禁用、只读时直接断言状态，不尝试强制点击。替换文本可用 `type('{selectall}新值')`，清空用 `clear()`。按证据选择 `blur()` 提交编辑或 `{enter}` 触发表单；要检验原生表单校验时点击提交按钮。动作会替换节点时另起查询核验终态。

新项目按 `cypress/e2e/<类别>/<用例名>.cy.js` 分文件，普通新建每文件一例。只有宿主明确允许的探索脚本可合并相关静态用例，每例可独立准备和断言。调整历史文件时保留无关用例、钩子和原断言。

用静态标题和命令链，不使用运行时注册、跳过、任意回调或插件。按宿主格式返回完整草案，将未覆盖点与原因写入摘要，交 `auto-review` 核对。不要执行或写入文件。
