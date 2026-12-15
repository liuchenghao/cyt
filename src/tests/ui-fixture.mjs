export const fixture = `
(() => {
  window.__calls = [];
  window.__settings = { provider: 'openai', model: 'test-model', baseUrl: '', hasApiKey: true, skillPaths: ['/skills'], projectsDirectory: '/generated' };
  window.__proposal = { proposalId: 'proposal-1', summary: '更新断言', specPath: 'cypress/e2e/home.cy.js',
    original: 'it("case", () => cy.get(".old"))', updated: 'it("case", () => cy.get(".new"))',
    pageScript: 'document.body.dataset.adjusted = "yes"', validation: { ok: true, tests: ['首页 / case'] } };
  const streams = [];
  window.EventSource = class {
    constructor() { streams.push(this); }
    addEventListener() {}
  };
  window.__emit = (event) => {
    if (event.phase && !event.runId && window.__activeRunId) event = {...event,runId:window.__activeRunId};
    streams.forEach(source => source.onmessage?.({data: JSON.stringify(event)}));
  };
  window.__runEvent = (status) => window.__emit({ id: 'case-1', phase: 'test', status,
    spec: 'cypress/e2e/home.cy.js', test: '首页 / case', command: '', detail: '' });
  window.__commandEvent = (status, id = 'step-1', command = 'get ".old"') => window.__emit({ id, phase: 'command', status,
    spec: 'cypress/e2e/home.cy.js', test: '首页 / case', command, detail: '' });
  window.__click = (text, scope = document) => {
    const node = [...scope.querySelectorAll('button')].find(node => node.textContent === text && !node.closest('[hidden]'));
    if (!node) throw new Error('Missing button: ' + text);
    if (node.disabled) throw new Error('Disabled button: ' + text);
    node.click();
  };
  window.__submit = (scope) => scope.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (url, options) => {
    if (!String(url).startsWith('http://127.0.0.1:14721/call')) return originalFetch(url, options);
    const {command, args} = JSON.parse(options.body);
    window.__calls.push({command, args});
    let data;
    if (command === 'app_info') data = { browsers: [{label: 'WebView', path: 'webview://tauri'}] };
    else if (command === 'open_project') data = { root: args.path, baseUrl: 'http://localhost:8888', specs: ['cypress/e2e/home.cy.js'] };
    else if (command === 'ai_settings_get') data = window.__settings;
    else if (command === 'ai_settings_save') data = {...window.__settings, ...args.settings, hasApiKey: true};
    else if (command === 'ai_skills') data = [{name: 'code-test-design', path: '/skills/SKILL.md', description: '生成测试'}];
    else if (command === 'run_specs') {
      window.__activeRunId = args.request.runId;
      data = await new Promise(resolve => {window.__finishRun = resolve});
      window.__activeRunId = '';
    }
    else if (command === 'pause_run') data = await new Promise(resolve => {window.__finishPause = () => resolve({paused: true})});
    else if (command === 'probe_page_url') {
      if (window.__probeError) return new Response(JSON.stringify({ok:false,error:'页面探测超时'}), {status:400});
      data = {url: args.url, title: 'Kitchen', html: '<h1>Kitchen</h1>'};
    }
    else if (command === 'ai_project_generate') {
      data = {projectId: 'batch-1', projectName: '首页', summary: '首页测试', files: [{path: 'cypress/e2e/home.cy.js', content: 'describe("home",()=>{it("title",()=>{cy.visit("/");cy.get("h1").should("have.text","Kitchen")})})'}], validation: {ok:true, files:[{path:'cypress/e2e/home.cy.js',ok:true,tests:['home / title']}]}};
      if (window.__invalidProject && !args.request.repairIssues) data.validation = {ok:false,files:[{path:'cypress/e2e/home.cy.js',ok:false,error:'第 21 行：不支持的命令 within'}]};
      window.__emit({event:'ai-event',payload:{id:args.request.id,type:'model',provider:'custom',model:'configured-model'}});
      if (window.__holdAi) data = await new Promise(resolve => {window.__finishAi = () => resolve(data)});
      window.__projectProposal = data;
    }
    else if (command === 'ai_project_update') {
      if (window.__updateError) return new Response(JSON.stringify({ok:false,error:'规格修改失败'}), {status:400});
      const current = window.__projectProposal;
      const modified = new Map(args.request.files.map(file => [file.path, file.content]));
      const updated = current.files.map(file => ({...file, content: modified.get(file.path) ?? file.content}));
      const valid = !updated.some(file => file.content.includes('cy.unsupported'));
      data = {...current, projectId:'batch-edit-' + (window.__projectEditCount = (window.__projectEditCount || 0) + 1), files:updated,
        validation:{ok:valid,files:[{path:'cypress/e2e/home.cy.js',ok:valid,...(valid ? {tests:['home / title']} : {error:'不支持的命令 unsupported'})}]}};
      window.__projectProposal = data;
    }
    else if (command === 'ai_project_save') data = {projectPath:'/generated/batch-1',projectId:args.request.projectId};
    else if (command === 'ai_generate' || command === 'ai_adjust') {
      window.__emit({ event: 'ai-event', payload: {id: args.request.id, type: 'model', provider: 'custom', model: 'configured-model'} });
      window.__emit({ event: 'ai-event', payload: {id: args.request.id, type: 'tool_execution_start', toolName: 'project_read', path: 'src/views/survey.vue'} });
      window.__emit({ event: 'ai-event', payload: {id: args.request.id, type: 'finalizing', text: '正在整理最终提案…'} });
      window.__emit({ event: 'ai-event', payload: {id: args.request.id, type: 'text_delta', text: '正在分析 Skill…'} });
      if (window.__holdAi) data = await new Promise(resolve => {window.__finishAi = resolve});
      else data = window.__proposal;
    }
    else if (command === 'ai_cancel') { window.__finishAi?.(window.__proposal); data = {cancelled: true}; }
    else if (command === 'navigate_test_page') {
      data = {url: args.url, title: '链接目标', html: '<h1>目标页面</h1>', links: []};
      if (window.__holdNavigation) data = await new Promise(resolve => {window.__finishNavigation = () => resolve(data)});
    }
    else if (command === 'ai_page_context') data = {url: 'http://localhost:8888/index', html: '<div>home</div>'};
    else if (command === 'ai_page_apply') data = {applied: true};
    else if (command === 'ai_apply') data = {applied: true};
    else data = {};
    return new Response(JSON.stringify({ok: true, data}), { headers: {'content-type': 'application/json'} });
  };
})();
`
