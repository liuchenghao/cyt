import { parseAst } from 'rollup/parseAst'

const caseNames = new Set(['it','test','specify'])
const suiteNames = new Set(['describe','context'])
const deviceName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const casePath = /^cypress\/e2e\/([a-z][a-z0-9-]{0,63})\/([a-z0-9][a-z0-9-]{0,99})\.cy\.(?:js|jsx|ts|tsx)$/

export function projectOutputLayout(value = 'batch') {
  if (!['batch','case-per-file'].includes(value)) throw new Error('项目输出方式无效')
  return value
}

export function projectLayoutGuidance(layout, { allowMultipleCases = false } = {}) {
  if (layout === 'case-per-file' && allowMultipleCases) return '探索生成允许同一脚本包含多条静态 it/test/specify 用例，每条保留完整前置步骤、必要钩子和全部断言。按功能类别保存为 cypress/e2e/<类别>/<脚本名>.cy.js，目录和文件名使用小写字母、数字、短横线，不能使用 Windows 保留名。脚本至少包含一条用例，可独立运行，不依赖用例执行顺序，不使用 skip/only、动态循环或函数注册用例，不 import 其他脚本。'
  return layout === 'case-per-file'
    ? '输出方式：每个用例一个脚本，每类用例一个目录。按功能类别（如 login、register、home）组织为 cypress/e2e/<类别>/<用例名>.cy.js；目录和文件名使用小写字母、数字、短横线，不能使用 Windows 保留名。每个脚本必须只有一条 it/test/specify 用例，保留该用例完整的前置步骤、必要钩子和全部断言，使每个脚本可独立运行。不要用 skip/only、动态循环或函数注册多条用例，不要依赖其他用例的执行顺序，不要 import 其他脚本或用删除断言减少用例数量。'
    : ''
}

export function validateCasePath(filePath) {
  const match = casePath.exec(filePath)
  if (!match || deviceName.test(match[1]) || deviceName.test(match[2])) throw new Error(`分类用例路径无效：${filePath}；每类用例一个目录，路径须为 cypress/e2e/<类别>/<用例名>.cy.js`)
}

export function validateProjectLayout(files, layout, { allowMultipleCases = false } = {}) {
  if (projectOutputLayout(layout) !== 'case-per-file') return
  for (const file of files) {
    validateCasePath(file.path)
    let ast
    try { ast = parseAst(file.content) }
    catch (error) {
      const offset=Number.isInteger(error.pos)?Math.min(Math.max(error.pos,0),file.content.length):null
      const before=offset==null?'':file.content.slice(0,offset)
      const line=offset==null?null:before.split(/\r\n|\r|\n/).length
      const column=offset==null?null:before.length-Math.max(before.lastIndexOf('\n'),before.lastIndexOf('\r'))
      const diagnostic={path:file.path,line,column,message:error.message || 'JavaScript 解析失败'}
      const failure=new Error(`用例脚本 JavaScript 语法无效：${file.path}${line==null?'':`；第 ${line} 行，第 ${column} 列`}；${diagnostic.message}`)
      failure.diagnostic=diagnostic
      throw failure
    }
    const registrations = new Set()
    function register(statements) {
      for (const statement of statements) {
        const call = statement.type === 'ExpressionStatement' ? statement.expression : null
        if (call?.type !== 'CallExpression' || call.callee.type !== 'Identifier') continue
        const name = call.callee.name
        if (!caseNames.has(name) && !suiteNames.has(name)) continue
        const [title, callback] = call.arguments
        if (title?.type !== 'Literal' || typeof title.value !== 'string' || !['ArrowFunctionExpression','FunctionExpression'].includes(callback?.type) || callback.async || callback.generator) {
          throw new Error(`用例必须静态声明标题与回调：${file.path}`)
        }
        registrations.add(call)
        if (suiteNames.has(name) && callback.body.type === 'BlockStatement') register(callback.body.body)
      }
    }
    register(ast.body)
    const pending = [ast]
    let cases = 0, visited = 0
    while (pending.length) {
      if (++visited > 200000) throw new Error('用例脚本 AST 超过校验上限')
      const node = pending.pop()
      if (node.type === 'CallExpression') {
        let root = node.callee
        while (root?.type === 'MemberExpression') root = root.object
        if (root?.type === 'Identifier' && (caseNames.has(root.name) || suiteNames.has(root.name)) && root !== node.callee) throw new Error(`分类用例不允许 skip/only 或动态注册：${file.path}`)
        if (node.callee?.type === 'Identifier' && (caseNames.has(node.callee.name) || suiteNames.has(node.callee.name))) {
          if (!registrations.has(node)) throw new Error(`用例不允许条件、循环或函数动态注册：${file.path}`)
          if (caseNames.has(node.callee.name)) cases++
        }
        if (node.callee?.type === 'Identifier' && ['eval','Function','require'].includes(node.callee.name)) throw new Error(`分类用例不允许动态加载或注册：${file.path}`)
      }
      if (['ImportDeclaration','ImportExpression','ExportAllDeclaration','ExportNamedDeclaration','ExportDefaultDeclaration'].includes(node.type)
        || node.type === 'NewExpression' && node.callee?.name === 'Function') throw new Error(`分类用例不允许动态加载或导入其他脚本：${file.path}`)
      if (node.type === 'VariableDeclarator' && node.init?.type === 'Identifier' && (caseNames.has(node.init.name) || suiteNames.has(node.init.name))) throw new Error(`分类用例不允许别名动态注册：${file.path}`)
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) pending.push(...value.filter(item => item && typeof item.type === 'string'))
        else if (value && typeof value.type === 'string') pending.push(value)
      }
    }
    if (allowMultipleCases && cases === 0) throw new Error(`探索用例脚本至少需要一条静态用例：${file.path}`)
    if (!allowMultipleCases && cases !== 1) throw new Error(`每个用例脚本必须只有一条用例：${file.path} 当前有 ${cases} 条；请拆分为独立脚本并保留钩子与断言`)
  }
}
