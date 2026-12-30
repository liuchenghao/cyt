export const fixture = `
(() => {
  window.__calls = [];
  window.__operations = [];
  window.__feedbackData = {feedback:[],repairs:[],schedule:{enabled:true,hour:20,minute:0,lastRunDay:null},sourceWorkspace:null,sourceReadOnly:false,installed:false,installedStyleRepairId:null,styleCss:''};
  window.confirm = () => true;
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
  const pageRecords = (records, args) => {
    const pageSize=args.pageSize || 20,total=records.length,totalPages=Math.max(1,Math.ceil(total/pageSize)),page=Math.min(args.page || 1,totalPages)
    const end=total-(page-1)*pageSize
    return {items:records.slice(Math.max(0,end-pageSize),end).reverse(),total,page,pageSize,totalPages,operationsDirectory:'/private/feedback'}
  };
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (url, options) => {
    if (!String(url).startsWith('http://127.0.0.1:14721/call')) return originalFetch(url, options);
    const {command, args} = JSON.parse(options.body);
    window.__calls.push({command, args});
    let data;
    if (command === 'app_info') data = { browsers: [{label: 'WebView', path: 'webview://tauri'}] };
    else if (command === 'ai_cypress_status') data={ready:true,version:'16.3.0'};
    else if (command === 'open_project') data = { root: args.path, baseUrl: 'http://localhost:8888', specs: ['cypress/e2e/home.cy.js'] };
    else if (command === 'ai_operation_record') { data={id:'operation-'+(__operations.length+1),createdAt:new Date().toISOString(),...args};__operations.push(data); }
    else if (command === 'ai_operation_list') {
      if(args.page || args.pageSize){const {items,...pagination}=pageRecords(window.__pagedOperations || __operations,args);data={...pagination,operations:items};}
      else data={operations:__operations.slice(-(args.limit || 100)),operationsDirectory:'/private/feedback'};
    }
    else if (command === 'ai_feedback_history') {
      const entries=args.kind==='feedback'?__feedbackData.feedback:__feedbackData.repairs.map(item=>({...item,files:(item.files || []).map(file=>typeof file==='string'?file:file.path)}));
      const {items,...pagination}=pageRecords(entries,args);data={...pagination,entries:items};
    }
    else if (command === 'ai_feedback_create') { data={id:'feedback-'+(__feedbackData.feedback.length+1),state:'pending',createdAt:new Date().toISOString(),...args};__feedbackData.feedback.push(data); }
    else if (command === 'ai_feedback_list') data=__feedbackData;
    else if (command === 'ai_feedback_source_set') {__feedbackData.sourceWorkspace=args.path;__feedbackData.sourceReadOnly=__feedbackData.installed&&!args.path;data={path:args.path,canApply:!__feedbackData.sourceReadOnly};}
    else if (command === 'ai_feedback_style_get') data={repairId:__feedbackData.installedStyleRepairId,css:__feedbackData.styleCss};
    else if (command === 'ai_feedback_style_apply') {const entry=__feedbackData.repairs.find(item=>item.id===args.repairId);__feedbackData.installedStyleRepairId=entry.id;__feedbackData.styleCss=entry.files.filter(file=>['src/styles.css','src/workspace.css'].includes(file.path)).map(file=>file.updated).join('\\n');data={repairId:entry.id};}
    else if (command === 'ai_feedback_style_rollback') {__feedbackData.installedStyleRepairId=null;__feedbackData.styleCss='';data={repairId:null};}
    else if (command === 'ai_feedback_config') { __feedbackData.schedule.enabled=args.enabled;data=__feedbackData.schedule; }
    else if (command === 'ai_feedback_run') { data={id:'repair-1',state:'queued',feedbackIds:__feedbackData.feedback.filter(f=>f.state==='pending').map(f=>f.id),files:[],validation:{syntax:'not-run'},trigger:'manual',createdAt:new Date().toISOString()};__feedbackData.repairs.push(data); }
    else if (command === 'ai_feedback_cancel') { __feedbackData.repairs.filter(r=>['queued','running'].includes(r.state)).forEach(r=>r.state='cancelled');data={cancelled:['repair-1']}; }
    else if (command === 'ai_feedback_apply' || command === 'ai_feedback_rollback') { data=__feedbackData.repairs.find(r=>r.id===args.repairId);data.state=command==='ai_feedback_apply'?'applied':'rolled-back'; }
    else if (command === 'ai_config_package_list') data={active:null,previous:null,canRollback:false,installed:[]};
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
      data.outputLayout=args.request.outputLayout || (args.request.resumeToken ? window.__projectOutputLayout : '') || 'batch';
      window.__projectOutputLayout=data.outputLayout;
      if(data.outputLayout==='case-per-file') {
        data.files=data.files.map(file=>({...file,path:'cypress/e2e/home/home-title.cy.js'}));
        data.validation.files=data.validation.files.map(file=>({...file,path:'cypress/e2e/home/home-title.cy.js'}));
      }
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
        validation:{ok:valid,files:[{path:updated.find(file=>file.path.includes('.cy.')).path,ok:valid,...(valid ? {tests:['home / title']} : {error:'不支持的命令 unsupported'})}]}};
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
