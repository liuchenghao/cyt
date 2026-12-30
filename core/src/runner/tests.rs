use super::{run_project, RunOptions};
use crate::{browsers, example_project, free_port};
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

#[test]
fn project_tasks_wait_for_synchronous_checks_and_yield_typed_results() {
    use serde_json::{json, Value};
    struct Tasks(Mutex<Vec<Value>>);
    impl super::TaskRunner for Tasks {
        fn execute(&self, name: &str, arg: Option<Value>, timeout: Option<u64>, _: &mut dyn FnMut() -> Result<(), String>) -> Result<Value, String> {
            self.0.lock().unwrap().push(json!([name, arg, timeout]));
            Ok(json!({"items":[{"active":false}]}))
        }
    }
    let source = r#"
        it('ok',()=>{
            const payload = {id:42, value:null}
            cy.task('save',payload,{timeout:500}).its('items.0.active').should('eq',false)
            cy.window().then(win=>{
                const current = win.location.pathname
                cy.task('record','path=' + current)
                expect(current).to.eq('/ready')
            }).its('items').should('have.length',1)
        })
        it('failed',()=>{cy.window().then(w=>{
            cy.task('never','path='+w.location.pathname)
            expect(w.location.pathname).to.eq('/other')
        })})
    "#;
    let tasks = Tasks(Mutex::new(vec![]));
    let stop = Arc::new(AtomicBool::new(false));
    let mut session = super::ChromeSession::from_script(Box::new(|expression| {
        assert_eq!(expression, "location.pathname");
        Ok(json!("/ready"))
    }), stop.clone(), Arc::new(Mutex::new(None)));
    let tests = crate::spec::parse_with_tasks(source).unwrap();
    for (test, expected) in tests.iter().zip(["passed","failed"]) {
        let policy = super::CasePolicy { tasks: Some(&tasks), ..super::CasePolicy::new() };
        let result = super::run_case(&mut session, policy, "file", test, "", &stop, None, &|_|{}, &mut 1).ok().unwrap();
        assert_eq!(result.status, expected, "{result:?}");
    }
    assert_eq!(*tasks.0.lock().unwrap(), [json!(["save",{"id":42,"value":null},500]),json!(["record","path=/ready",null])]);
}

#[test]
fn chain_variables_in_real_browsers() {
    struct NoTasks;
    impl super::TaskRunner for NoTasks {
        fn execute(&self,_:&str,_:Option<serde_json::Value>,_:Option<u64>,_:&mut dyn FnMut()->Result<(),String>)->Result<serde_json::Value,String>{
            panic!("失败断言之后不得派发任务")
        }
    }
    run_fixture(include_str!("../../tests/fixtures/chain-variables.html"),
        include_str!("../../tests/fixtures/chain-variables.cy.js"),6,
        &["第 54 行", "第 59 行"],Some(&NoTasks));
}

#[test]
fn stopping_at_a_command_boundary_prevents_dispatch() {
    use std::sync::atomic::Ordering;
    let stop = Arc::new(AtomicBool::new(false));
    let mut session = super::ChromeSession::from_script(
        Box::new(|_| panic!("停止后不应执行页面操作")),
        Arc::clone(&stop), Arc::new(Mutex::new(None)),
    );
    let call = super::Call { line: None, chain_start: false, method: "viewport".into(), args: vec!["1024".into(), "768".into()], timeout_ms: None, force: false, expected_scalar: None, expected_dom: None, checks: Vec::new(), task_input: None, route: Vec::new() };
    let report = |event: super::RunEvent| {
        assert_eq!(event.status, "running");
        stop.store(true, Ordering::SeqCst);
    };
    let result = super::exec_chain(&mut session, "http://localhost", &[call], "spec", "case", &stop, &report, &mut 1, &mut None, &mut Default::default());
    assert!(matches!(result, Err(super::StepError::Stopped)));
}

#[test]
fn pinned_run_does_not_hide_failure_in_last_step() {
    let stop = Arc::new(AtomicBool::new(false));
    let mut session = super::ChromeSession::from_script(
        Box::new(|_| panic!("本测试只执行 viewport")),
        Arc::clone(&stop), Arc::new(Mutex::new(None)),
    );
    let source = "it('bad viewport', () => { cy.viewport(0, 800) })";
    let test = super::parse_spec(source).unwrap().remove(0);
    for command in [0, 1] {
        let limit = super::Until { spec: "spec.cy.js".into(), test: test.title(), command };
        let result = super::run_case(&mut session, super::CasePolicy::new(), "spec.cy.js", &test, "http://localhost", &stop,
            Some(&limit), &|_| {}, &mut 1).ok().unwrap();
        assert_eq!(result.status, "failed", "步骤失败不能标成已停下");
        assert!(result.error.unwrap().contains("viewport"));
    }
}

#[test]
fn whole_case_reruns_report_the_result_and_execute_cleanup() {
    let stop = Arc::new(AtomicBool::new(false));
    let mut session = super::ChromeSession::from_script(
        Box::new(|_| panic!("本测试不需要页面操作")),
        Arc::clone(&stop), Arc::new(Mutex::new(None)),
    );
    for (cleanup, expected) in [("cy.wait(0)", "passed"), ("cy.viewport(0, 800)", "failed")] {
        let source = format!("afterEach(() => {{ {cleanup} }}); it('whole case', () => {{ cy.wait(0) }})");
        let test = super::parse_spec(&source).unwrap().remove(0);
        let limit = super::Until { spec: "spec.cy.js".into(), test: test.title(), command: 0 };
        let events = Mutex::new(Vec::new());
        let result = super::run_case(&mut session, super::CasePolicy::new(), "spec.cy.js", &test, "http://localhost", &stop,
            Some(&limit), &|event| events.lock().unwrap().push(event), &mut 1).ok().unwrap();
        assert_eq!(result.status, expected, "整条用例执行后必须显示真实结果，包含清理步骤");
        assert_eq!(events.lock().unwrap().last().unwrap().status, expected);
        if expected == "failed" { assert!(result.error.unwrap().contains("viewport")); }
    }
}

#[test]
fn request_exchange_checks_url_and_body_keys() {
    assert!(super::judge_exchange("include", "phoneNumber=abc", "http://127.0.0.1/xhhp-api/phoneCode?phoneNumber=abc", "").is_ok());
    assert!(super::judge_exchange("have.property", "key", "", r#"{"key":"a","reqBody":"b"}"#).is_ok());
    assert!(super::judge_exchange("have.property", "missing", "", r#"{"key":"a"}"#).is_err());
    assert!(super::judge_yielded("not.be.null", "", "kept").is_ok());
    assert!(super::judge_yielded("not.be.null", "", "").is_err());
    assert!(matches!(super::judge_text("not.include", "/resetPswd", "/login"), super::Attempt::Done));
}

#[test]
fn invoke_text_number_is_compared_once() {
    assert!(super::judge_yielded("be.lessThan", "60", "58秒后重试").is_ok());
    assert!(super::judge_yielded("be.greaterThan", "50", "58秒后重试").is_ok());
    assert!(super::judge_yielded("be.lessThan", "60", "60秒后重试").is_err());
    assert!(super::judge_yielded("be.greaterThan", "50", "获取验证码").is_err());
}

#[test]
fn run_project_executes_memory_override_without_changing_source() {
    let browser = browsers()
        .into_iter()
        .find(|item| item.name == "chrome")
        .expect("本机需要 Chrome");
    let project = example_project().unwrap();
    let spec = "cypress/e2e/home.cy.js";
    let path = project.join(spec);
    let original = std::fs::read_to_string(&path).unwrap();
    let overlay = original.replace("Kitchen", "Overlay title");
    let summary = run_project(
        RunOptions {
            mode: super::RunMode::Run,
            project: project.clone(),
            specs: vec![spec.into()],
            overrides: [(spec.to_string(), overlay)].into_iter().collect(),
            browser: PathBuf::from(browser.path),
            headless: true,
            ignore_certificate_errors: false,
            viewport: None,
            base_url: Some(format!("http://127.0.0.1:{}", free_port().unwrap())),
            stop: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            page: None,
            until: None,
            hold: None,
        },
        &|_| {},
    ).unwrap();
    assert_eq!(summary.failed, 1, "覆盖版断言应失败：{summary:?}");
    assert_eq!(summary.passed, 1, "同规格其他用例仍应正常执行：{summary:?}");
    assert_eq!(std::fs::read_to_string(path).unwrap(), original, "执行覆盖不能修改源文件");
}

#[test]
fn named_static_responses_reach_the_browser_and_preserve_real_failures() {
    let browser = browsers().into_iter().find(|item| item.name == "chrome").expect("本机需要 Chrome");
    struct TemporaryProject(PathBuf);
    impl Drop for TemporaryProject {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
    }
    let project = TemporaryProject(std::env::temp_dir().join(format!("ttt-static-response-{}-{}", std::process::id(), free_port().unwrap())));
    std::fs::create_dir_all(project.0.join("cypress/e2e")).unwrap();
    std::fs::write(project.0.join("cypress.config.js"), "module.exports = { e2e: { specPattern: 'cypress/e2e/**/*.cy.js' } }").unwrap();
    std::fs::write(project.0.join("index.html"), r#"<!doctype html><html><body>
        <h1>Owned response fixture</h1><p id="status"></p><p id="result"></p><p id="enabled"></p>
        <script>fetch('/api/v1/auth/captcha').then(async response => {
          const data = await response.json();
          document.querySelector('#status').textContent = String(response.status);
          document.querySelector('#result').textContent = data.msg;
          document.querySelector('#enabled').textContent = String(data.enabled);
        });</script></body></html>"#).unwrap();
    let source = r#"
        const captchaStub = {statusCode:200,body:{code:0,msg:'ok',enabled:true}}
        const captchaFailStub = {statusCode:503,body:{code:1,msg:'unavailable',enabled:false}}
        describe('static response',()=>{
          beforeEach(()=>{
            cy.intercept('GET','/api/v1/auth/captcha',captchaStub).as('captcha')
            cy.visit('/');cy.wait('@captcha')
          })
          it('successful response',()=>{
            cy.get('#status').should('have.text','200');cy.get('#result').should('have.text','ok');cy.get('#enabled').should('have.text','true')
          })
          it('failure response is preserved',()=>{
            cy.intercept('GET','/api/v1/auth/captcha',captchaFailStub).as('failure')
            cy.visit('/');cy.wait('@failure')
            cy.get('#status').should('have.text','503');cy.get('#result').should('have.text','unavailable');cy.get('#enabled').should('have.text','false')
          })
          it('wrong assertion still fails',()=>{cy.get('#result',{timeout:50}).should('have.text','not-ok')})
        })
    "#;
    let spec = project.0.join("cypress/e2e/response.cy.js");
    std::fs::write(&spec, source).unwrap();
    let summary = run_project(RunOptions { mode: super::RunMode::Run,
        project: project.0.clone(), specs: Vec::new(), overrides: Default::default(), browser: PathBuf::from(browser.path),
        headless: true, ignore_certificate_errors: false, viewport: None,
        base_url: Some(format!("http://127.0.0.1:{}", free_port().unwrap())),
        stop: Arc::new(AtomicBool::new(false)), pid: Arc::new(Mutex::new(None)), page: None, until: None, hold: None,
    }, &|_| {}).unwrap();
    assert_eq!(summary.passed, 2, "{summary:?}");
    assert_eq!(summary.failed, 1, "{summary:?}");
    assert!(!summary.cancelled);
    assert!(summary.tests[2].error.as_deref().unwrap_or("").contains("not-ok"), "{summary:?}");
    assert_eq!(std::fs::read_to_string(spec).unwrap(), source);
}

#[test]
fn dom_queries_and_yielded_values_in_browsers() {
    let html = r#"<!doctype html><html><body>
        <a href="/other">Open</a>
        <main class="box"><section class="box" id="inner">
          <a href="/detail" data-empty=""><span>Open</span></a>
          <ol><li class="on">A</li> text <li>B</li><li class="on">C</li><li>D</li></ol>
          <input id="name" oninput="this.dataset.changed='yes'"><input type="hidden"><div hidden>Hidden</div>
          <p data-label="x,y"> padded </p><aside><i></i></aside>
          <button data-state="idle" onclick="this.textContent=String(+this.textContent+1);setTimeout(()=>this.dataset.state='ready',180)">0</button>
        </section></main></body></html>"#;
    let source = r#"
        beforeEach(()=>{cy.visit('/')})
        it('scope and ancestors',()=>{
          cy.get('main').contains('a','Open').should('have.attr','href','/detail').children('span').should('have.text','Open')
          cy.get('main').contains('Open').parent('a').closest('a').should('have.attr','href').and('include','detail')
          cy.get('span').closest('.box').should('have.attr','id','inner')
          cy.get('span').parents('.box').should('have.length',2).first().should('have.attr','id','inner')
          cy.get('span').parentsUntil('main','.box').should('have.length',1)
          cy.get('li').parent().should('have.length',1).children('.on').should('have.length',2)
          cy.get('li').closest('ol').should('have.length',1)
          cy.get('main,section').find('li').should('have.length',4)
          cy.get('section').children('li').should('have.length',0)
          cy.get('[data-label="x,y"]').should('have.text',' padded ')
          cy.get('section').children(':is(ol,p):visible').should('have.length',2)
          cy.get('aside').should('not.be.empty').children().should('be.empty')
          cy.get('div,button').should('be.visible').filter(':visible').should('have.length',1)
        })
        it('sibling order, exclusions and limits',()=>{
          cy.get('ol').children().not('.on').invoke('text').should('equal','BD')
          cy.get('li').first().next().should('have.text','B').prev('.on').should('have.text','A')
          cy.get('li').first().next('.on').should('not.exist')
          cy.get('li').last().prev().prev('.on').should('not.exist')
          cy.get('li').first().nextAll('.on').should('have.text','C')
          cy.get('li').last().prevAll().invoke('text').should('eq','CBA')
          cy.get('li').first().nextUntil('.on').invoke('text').should('eq','B')
          cy.get('li').last().prevUntil(':first-child','.on').invoke('text').should('eq','C')
          cy.get('li.on').siblings().its('length').should('eq',4).and('be.gt',3)
          cy.get('li').eq(-1).siblings('.on').should('have.length',2)
          cy.get('li').last().next().its('length').should('eq',0)
          cy.get('li').should('have.text','ABCD').and('not.have.text','A').and('contain.text','D')
          cy.get('li').filter('.on').prevAll().should('have.text','BA')
          cy.get('li').not('.on').its('length',{timeout:250}).should('be.lt',3).and('not.equal',0)
        })
        it('attributes and form values',()=>{
          cy.get('main a').should('have.attr','data-empty','').and('not.have.attr','href','/other')
          cy.get('main a').should('have.attr','data-empty').and('eq','').and('exist')
          cy.get('main a').invoke('attr','data-empty').should('be.empty').and('not.be.null')
          cy.get('main a').invoke('attr','missing').should('be.undefined')
          cy.get('main a').invoke('attr','href').should('match','^/detail$')
          cy.get('div').should('not.be.visible').and('be.hidden').and('not.have.attr','title').and('be.undefined')
          cy.get('input').invoke('val','Ada').should('not.have.value','').invoke('val').should('eq','Ada')
          cy.get('input').last().should('have.value','Ada')
          cy.get('#name').should('not.have.attr','data-changed')
          cy.get('#name').trigger('input').should('have.attr','data-changed','yes')
        })
        it('retries the read without repeating the click',()=>{
          cy.get('button').click().should('have.attr','data-state').and('eq','ready')
          cy.get('button').should('have.text','1')
        })
        it('missing is not empty',()=>{cy.get('a').invoke('attr','missing').should('eq','',{timeout:50})})
        it('nonempty is not empty',()=>{cy.get('a').should('have.attr','href','',{timeout:50})})
        it('invalid selector cannot prove absence',()=>{cy.get('[').should('not.exist',{timeout:50})})
        it('invalid filter with no siblings',()=>{cy.get('li').last().next('[').should('not.exist')})
    "#;
    run_dom_fixture(html, source, 4, &["属性不存在", "/other", "", ""]);
}

#[test]
fn lost_response_does_not_replay_action_or_prove_absence() {
    let stop = Arc::new(AtomicBool::new(false));
    let mut calls = 0;
    let mut session = super::ChromeSession::from_script(
        Box::new(move |_| {
            calls += 1;
            match calls {
                1 => Ok(serde_json::Value::Null),
                2 => Err("execution context destroyed during navigation".into()),
                _ => panic!("结果未知时不能重复派发动作"),
            }
        }),
        Arc::clone(&stop), Arc::new(Mutex::new(None)),
    );
    let button = super::Subject::Element(super::Locator::css("button".into()));
    assert!(session.query(&button).is_err());
    let call = super::Call { line: None, chain_start: false, method: "click".into(), args: vec![], timeout_ms: None, force: false, expected_scalar: None, expected_dom: None, checks: Vec::new(), task_input: None, route: Vec::new() };
    let result = super::apply_call(&mut session, "", &call, &mut Some(button), &stop, false, super::COMMAND_TIMEOUT, &mut Default::default());
    assert!(matches!(result, Err(super::StepError::Failed(msg)) if msg.contains("navigation")));
}

#[test]
fn interactions_in_browsers() {
    run_dom_fixture(
        include_str!("../../tests/fixtures/actions.html"),
        include_str!("../../tests/fixtures/actions.cy.js"),
        9,
        &["遮挡", "禁用", "只读", "pointer-events", "单个元素", "脱离 DOM", "选项被禁用"],
    );
}

#[test]
fn aliases_and_callbacks_in_browsers() {
    run_dom_fixture(
        include_str!("../../tests/fixtures/aliases.html"),
        include_str!("../../tests/fixtures/aliases.cy.js"),
        4,
        &["第 2 条 expect", "条 expect", "不满足 eq", "第 2 条 expect", "中间字段不存在"],
    );
}

#[test]
fn then_reads_once_while_should_retries_the_whole_group() {
    for (method, expected, reads) in [("then", "failed", 1), ("should", "passed", 2)] {
        let count = Arc::new(Mutex::new(0));
        let seen = count.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let mut session = super::ChromeSession::from_script(Box::new(move |_| {
            let mut n = seen.lock().unwrap();
            *n += 1;
            Ok(serde_json::json!(if *n == 1 { "loading" } else { "ready" }))
        }), stop.clone(), Arc::new(Mutex::new(None)));
        let source = format!("it('reads',()=>{{cy.title().{method}(t=>{{expect(t).to.include('a');expect(t).to.eq('ready')}})}})");
        let test = super::parse_spec(&source).unwrap().remove(0);
        let result = super::run_case(&mut session, super::CasePolicy::new(), "spec", &test, "", &stop, None, &|_| {}, &mut 1).ok().unwrap();
        assert_eq!(result.status, expected, "{result:?}");
        assert_eq!(*count.lock().unwrap(), reads);
    }
}

#[test]
fn network_exchanges_in_browsers() {
    run_dom_fixture(
        include_str!("../../tests/fixtures/network.html"),
        include_str!("../../tests/fixtures/network.cy.js"),
        8,
        &["实际为 405", "不存在", "不满足 eq", "等待 @list 超时", "等待 @post 超时", "网络请求失败"],
    );
}

fn run_dom_fixture(html: &str, source: &str, passes: usize, errors: &[&str]) {
    run_fixture(html, source, passes, errors, None);
}

struct Echo;
impl super::TaskRunner for Echo {
    fn execute(&self, name: &str, arg: Option<serde_json::Value>, _: Option<u64>, _: &mut dyn FnMut() -> Result<(), String>) -> Result<serde_json::Value, String> {
        assert_eq!(name, "echo", "a failed synchronous assertion must not dispatch a task");
        Ok(arg.unwrap())
    }
}

#[test]
fn dom_tasks_keep_typed_checks_and_log_the_same_observation() {
    run_fixture(r#"<!doctype html><meta charset="utf-8">
        <section><span>  A😀    Z  </span><i style="display:none"></i><i></i></section>
        <section><i style="opacity:0"></i></section><section></section>"#, r#"
        function hasMask(card) {
            const mask = card.find('i')
            return mask.length > 0 && mask.css('display') !== 'none'
        }
        it('keeps raw text, trimmed text, UTF-16 slices and counts distinct',()=>{
            cy.visit('/')
            cy.get('section').first().then(card=>{
                const title=card.find('span').text()
                const normalized=card.find('span').text().replace(/\s+/g,' ').trim()
                const n=card.find('i').length
                cy.task('echo','n='+n+' first='+JSON.stringify(normalized.slice(0,3))+' all='+title.trim())
                expect(n).to.be.lte(2)
                expect(n).to.be.gte(2)
                expect(title).to.eq('  A😀    Z  ')
                expect(title.trim()).to.eq('A😀    Z')
                expect(normalized).to.have.length.above(4)
                expect(normalized).to.eq('A😀 Z')
            }).should('eq','n=2 first="A😀" all=A😀    Z')
            cy.window().then(w=>{
                const count=w.document.querySelectorAll('section i').length
                cy.task('echo','count='+count)
                expect(count).to.eq(3)
            }).should('eq','count=3')
            cy.window().then(w=>{
                const n=w.document.querySelectorAll('i').length
                cy.task('echo','path='+w.location.pathname).should('eq','path=/')
                cy.task('echo','rows='+n)
                expect(n).to.eq(3)
            }).should('eq','rows=3')
        })
        it('checks display of the first match, including hidden and empty collections',()=>{
            cy.visit('/')
            cy.get('section').first().then(c=>{
                cy.task('echo','shown='+hasMask(c))
                expect(hasMask(c)).to.eq(false)
            }).should('eq','shown=false')
            cy.get('section').eq(1).then(c=>{expect(hasMask(c)).to.eq(true)})
            cy.get('section').eq(2).then(c=>{expect(hasMask(c)).to.eq(false)})
        })
        it('a failed second check cancels the whole task',()=>{
            cy.visit('/')
            cy.get('section').first().then(c=>{
                const rows=c.find('i')
                cy.task('never','n='+rows.length)
                expect(rows.length).to.eq(2)
                expect(rows.length).to.be.lte(1)
            })
        })
    "#, 2, &["第 2 条 expect：元素数量为 2"], Some(&Echo));
}

#[test]
fn dynamic_replies_and_queued_tasks_in_browsers() {
    run_fixture(include_str!("../../tests/fixtures/network.html"), r#"
        const Row=(id,key,label='01')=>({id,key,label,kind:'4'})
        it('selects typed rows and independently counts starts',()=>{
            let total=0, second=0, seen=false
            const history=[]
            cy.intercept('GET','/items.json',r=>{
                const page=String(r.query.page)
                total++
                if(page==='2') second++
                if(page!=='1') { seen=true }
                history.push(r.query)
                const data=Array.from({length:2},(_,i)=>Row(i+1,'k'+i))
                const rows=page==='1'?data:[]
                r.reply({body:{rows:rows,total:rows.length}})
            }).as('items')
            cy.visit('/')
            cy.get('#batch').click()
            cy.wait('@items').then(r=>{
                expect(r.response.body.total).to.eq(2)
                expect(r.response.body.rows[1].id).to.eq(2)
                expect(r.response.body.rows[1].key).to.eq('k1')
                expect(r.response.body.rows[1].label).to.eq('01')
                expect(r.response.body.rows[1].kind).to.eq('4')
            })
            cy.wait('@items').its('response.body.total').should('eq',0)
            cy.get('@items.all').should('have.length',2)
            cy.then(()=>{expect(total).to.eq(2)})
            cy.then(()=>{expect(second).to.eq(1)})
            cy.then(()=>{expect(seen).to.eq(true)})
            cy.then(()=>{expect(history[1].page).to.eq('2')})
            cy.task('echo','queued='+total+','+second).should('eq','queued=0,0')
        })
        it('listener leaves the real XHR response intact',()=>{
            let n=0
            cy.intercept('GET','/items.json',()=>{n++}).as('items')
            cy.visit('/?x=1#end')
            cy.get('#xhr').click()
            cy.wait('@items').its('response.body.rows.0.id').should('eq',42)
            cy.then(()=>{expect(n).to.eq(1)})
            cy.window().then(w=>{
                cy.task('echo','query='+w.location.search+' hash='+w.location.hash)
                expect(w.location.hash).to.eq('#end')
            }).should('eq','query=?x=1 hash=#end')
        })
        it('checks all text even when logging only the beginning',()=>{
            cy.visit('/')
            cy.get('body').then(b=>{
                const t=b.find('button').first().text().replace(/\s+/g,' ').trim()
                cy.task('echo','text='+JSON.stringify(t.slice(0,2)))
                expect(t).to.eq('Post')
            }).should('eq','text="Po"')
        })
        it('a failed text assertion prevents the queued log',()=>{
            cy.visit('/')
            cy.get('#post').then(b=>{
                const t=b.text()
                cy.task('never','text='+JSON.stringify(t))
                expect(t).to.include('missing')
            })
        })
    "#, 3, &["第 1 条 expect：元素文本"], Some(&Echo));
}

#[test]
fn captures_requests_and_page_snapshots_in_browsers() {
    run_fixture(include_str!("../../tests/fixtures/capture.html"), r#"
        it('keeps start order when replies finish in reverse order', () => {
            const seen = []
            cy.intercept('GET','/items', r=>{
                seen.push(r.query)
                if (r.query.page === '1') { return r.reply({delay:350,body:1}) }
                r.reply({body:2})
            }).as('items')
            cy.visit('/')
            cy.then(()=>{expect(seen).to.have.length(0)})
            cy.get('#start').click()
            cy.wait('@items').its('response.body').should('eq',2)
            cy.then(()=>{
                expect(seen).to.have.length(2)
                expect(seen[0].q).to.eq('a b+c')
                expect(seen[0].tag[1]).to.eq('y')
                expect(seen[1].page).to.eq('2')
            })
            cy.wait('@items').its('response.body').should('eq',1)
            cy.reload()
            cy.then(()=>{cy.task('echo','queries='+JSON.stringify(seen))}).should('include','"page":"2"')
        })
        it('filters assignments but still responds and counts all hits', () => {
            let q = null
            cy.intercept('GET','/items', r=>{
                if (String(r.query.page) === '1') q = r.query
                r.reply({body:{}})
            }).as('items')
            cy.visit('/')
            cy.get('#start').click()
            cy.get('@items.all').should('have.length',2)
            cy.then(()=>{expect(q.page).to.eq('1');expect(q.name).to.be.undefined})
        })
        it('distinguishes initial null, explicit null, false and missing after wait', () => {
            let received = null
            cy.intercept('POST','/save', r=>{received=r.body;return r.reply({body:{}})}).as('save')
            cy.visit('/')
            cy.window().then(()=>{expect(received && received.note).to.be.null})
            cy.get('#post').click()
            cy.wait('@save')
            cy.window().then(()=>{
                cy.task('echo','id='+JSON.stringify(received && received.rows[0].id))
                expect(received).to.not.be.null
                expect(received.active).to.eq(false)
                expect(received.note).to.be.null
                expect(received.other).to.be.undefined
            }).should('eq','id=7')
            cy.then(()=>{cy.task('echo','other='+JSON.stringify(received.other))}).should('eq','other=undefined')
        })
        it('reads trimmed UTF-16 length and distinguishes empty storage from missing', () => {
            cy.visit('/')
            cy.window().then(w=>{
                const t = document.body.innerText.trim()
                cy.task('echo','url='+w.location.pathname+' len='+t.length)
                expect(t).to.have.length(3)
                expect(t.length).to.eq(3)
            }).should('eq','url=/ len=3')
            cy.window().then(w=>{
                const val = w.localStorage.getItem('empty')
                cy.task('echo','present='+(val !== null)+' path='+w.location.pathname)
                expect(val).to.not.be.null
            }).should('eq','present=true path=/')
            cy.window().then(w=>{const missing=w.localStorage.getItem('unset');expect(missing).to.be.null})
        })
        it('rejects unguarded reads on null', () => {
            let q = null
            cy.intercept('GET','/items', r=>{q=r.query;r.reply({body:1})})
            cy.then(()=>{expect(q.page).to.be.undefined})
        })
        it('never dispatches on a failed check', () => {
            cy.visit('/')
            cy.window().then(w=>{
                const val=w.localStorage.getItem('unset')
                cy.task('never','exists='+(val !== null))
                expect(val).to.not.be.null
            })
        })
        it('does not invent a value for unreadable bodies', () => {
            let data = null
            cy.intercept('POST','/stream', r=>{data=r.body;r.reply({body:1})})
            cy.visit('/?stream')
            cy.get('#start').click()
            cy.then(()=>{expect(data).to.be.null})
        })
        it('does not silently truncate request history', () => {
            const seen = []
            cy.intercept('GET','/many', r=>{seen.push(r.query);r.reply({delay:1500,body:1})})
            cy.visit('/?overflow')
            cy.get('#start').click()
            cy.then(()=>{expect(seen.length).to.eq(64)})
        })
    "#, 4, &["中间字段为 null", "第 1 条 expect", "无法同步采集请求体", "请求采集历史超过 64 条"], Some(&Echo));
}

#[test]
fn counted_query_responses_in_browsers() {
    run_fixture(include_str!("../../tests/fixtures/network.html"), r#"
        it('counts the correct route independently of aliases and consumed responses', () => {
            let hits = 0
            cy.intercept('GET', '/items.json', (req) => {
                hits++
                if (String(req.query.page) === '1') {
                    req.reply({statusCode: 409, body: {branch: 'first'}})
                    return
                }
                return req.reply({body: {branch: 'default'}})
            }).as('items')
            cy.intercept('GET', '/items.jsonx', r => r.reply({body:{}})).as('other')
            cy.visit('/')
            cy.then(() => { cy.task('echo','before='+hits); expect(hits).to.eq(0) }).should('eq','before=0')
            cy.get('#batch').click()
            cy.wait('@items').then(r=>{expect(r.response.statusCode).to.eq(409);expect(r.response.body.branch).to.eq('first')})
            cy.wait('@items').its('response.body.branch').should('eq','default')
            cy.window().then(w=>{
                cy.task('echo','n='+hits+' path='+w.location.pathname)
                expect(hits).to.eq(2)
                expect(w.location.pathname).to.eq('/')
            }).should('eq','n=2 path=/')
            cy.get('@other.all').should('have.length',1)
            cy.then(() => { expect(hits).to.be.greaterThan(1) })
            cy.get('#batch').click()
            cy.get('#result').should('have.text','complete')
            cy.get('@other.all').should('have.length',2)
            cy.get('@items.all').should('have.length',4)
            cy.reload()
            cy.window().then(() => { expect(hits).to.eq(4) })
        })
        it('tracks a boolean without an alias and uses the negative branch', () => {
            let seen = false
            cy.intercept('GET','/items.json', r=>{
                seen = true
                if (r.query.page !== '2') { r.reply({body:{rows:[{id:17}]}}) }
                else { r.reply({body:{rows:[{id:21}]}}) }
            })
            cy.visit('/')
            cy.get('#xhr').click()
            cy.get('#result').should('have.text','200:17')
            cy.window().then(()=>{expect(seen).to.eq(true);cy.task('echo','seen='+seen)}).should('eq','seen=true')
        })
        it('a wrong count fails before dispatch', () => {
            let hits = 0
            cy.intercept('GET','/items.json', r=>{ hits += 1; r.reply({body:{}}) })
            cy.visit('/')
            cy.then(()=>{cy.task('never','hits='+hits);expect(hits).to.eq(1)})
        })
    "#, 2, &["hits 实际为 0"], Some(&Echo));
}

fn run_fixture(html: &str, source: &str, passes: usize, errors: &[&str], tasks: Option<&dyn super::TaskRunner>) -> Vec<String> {
    let details = Mutex::new(Vec::new());
    struct Fixture(PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
    }
    let root = Fixture(std::env::temp_dir().join(format!("ttt-dom-{}-{}", std::process::id(), free_port().unwrap())));
    std::fs::create_dir_all(root.0.join("cypress/e2e")).unwrap();
    if tasks.is_none() {
        assert_eq!(crate::validate_spec(source).unwrap().len(), passes + errors.len());
    } else {
        assert!(crate::validate_spec(source).is_err());
        assert_eq!(crate::spec::parse_with_tasks(source).unwrap().len(), passes + errors.len());
    }
    std::fs::write(root.0.join("index.html"), html).unwrap();
    std::fs::write(root.0.join("items.json"), r#"{"rows":[{"id":42}]}"#).unwrap();
    std::fs::write(root.0.join("late.js"), "history.pushState({}, '', '/ready')").unwrap();
    std::fs::write(root.0.join("cypress/e2e/dom.cy.js"), source).unwrap();
    let mut ran = false;
    for browser in browsers().into_iter().filter(|b| matches!(b.name.as_str(), "chrome" | "firefox")) {
        let summary = super::run_project_with_tasks(RunOptions {
            mode: super::RunMode::Run,
            project: root.0.clone(), specs: Vec::new(), overrides: Default::default(), browser: PathBuf::from(browser.path),
            headless: true, ignore_certificate_errors: false, viewport: None, base_url: None,
            stop: Arc::new(AtomicBool::new(false)), pid: Arc::new(Mutex::new(None)), page: None, until: None, hold: None,
        }, &|event| {
            if event.status == "passed" && !event.detail.is_empty() {
                details.lock().unwrap().push(event.detail);
            }
        }, tasks).unwrap();
        assert_eq!(summary.tests.len(), passes + errors.len(), "{}: {summary:?}", browser.name);
        for result in &summary.tests[..passes] {
            assert_eq!(result.status, "passed", "{}: {result:?}", browser.name);
        }
        for (result, expected) in summary.tests[passes..].iter().zip(errors) {
            assert_eq!(result.status, "failed", "{}: {result:?}", browser.name);
            assert!(result.error.as_deref().is_some_and(|e| e.contains(expected)),
                "{}: {result:?} expected {expected}", browser.name);
        }
        ran = true;
    }
    assert!(ran, "需要 Chrome 或 Firefox");
    details.into_inner().unwrap()
}

#[test]
fn kitchen_reports_two_passes_and_one_failure() {
    let browser = browsers()
        .into_iter()
        .find(|item| item.name == "chrome")
        .expect("本机需要 Chrome");
    let port = free_port().unwrap();
    let summary = run_project(
        RunOptions {
            mode: super::RunMode::Run,
            project: example_project().unwrap(),
            specs: Vec::new(),
            overrides: Default::default(),
            browser: PathBuf::from(browser.path),
            headless: true,
            ignore_certificate_errors: false,
            viewport: None,
            base_url: Some(format!("http://127.0.0.1:{port}")),
            stop: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            page: None,
            until: None,
            hold: None,
        },
        &|_| {},
    )
    .unwrap();
    assert_eq!(summary.passed, 5, "{summary:?}");
    assert_eq!(summary.failed, 1, "{summary:?}");
    assert!(!summary.cancelled);
}

#[test]
fn firefox_runs_kitchen_when_installed() {
    let path = PathBuf::from("/Applications/Firefox.app/Contents/MacOS/firefox");
    if !path.is_file() {
        return;
    }
    let port = free_port().unwrap();
    let summary = run_project(
        RunOptions {
            mode: super::RunMode::Run,
            project: example_project().unwrap(),
            specs: Vec::new(),
            overrides: Default::default(),
            browser: path,
            headless: true,
            ignore_certificate_errors: false,
            viewport: None,
            base_url: Some(format!("http://127.0.0.1:{port}")),
            stop: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            page: None,
            until: None,
            hold: None,
        },
        &|event| {
            if event.status != "passed" && event.status != "running" {
                println!("{} {} {} {}", event.phase, event.test, event.command, event.detail);
            }
        },
    )
    .unwrap();
    assert_eq!(summary.passed, 5, "{summary:?}");
    assert_eq!(summary.failed, 1, "{summary:?}");
}

#[test]
#[ignore = "需要本机 127.0.0.1:8888 上的登录应用"]
fn login_r11_against_local_app() {
    let browser = browsers()
        .into_iter()
        .find(|item| item.name == "chrome")
        .expect("本机需要 Chrome");
    let summary = run_project(
        RunOptions {
            mode: super::RunMode::Run,
            project: PathBuf::from("/Users/liu/company/zjs/workspace/WebProject/test/xhhp-front"),
            specs: vec!["cypress/e2e/login-explore-r11.cy.js".into()],
            overrides: Default::default(),
            browser: PathBuf::from(browser.path),
            headless: true,
            ignore_certificate_errors: false,
            viewport: None,
            base_url: Some("http://127.0.0.1:8888".into()),
            stop: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            page: None,
            until: None,
            hold: None,
        },
        &|event| {
            if event.status != "passed" && event.status != "running" {
                println!("{} {} {} {}", event.phase, event.test, event.command, event.detail);
            }
        },
    )
    .unwrap();
    assert_eq!(summary.failed, 0, "{summary:?}");
}

#[test]
#[ignore = "需要本机 127.0.0.1:8888 上的登录应用"]
fn login_r16_against_local_app() {
    let browser = browsers()
        .into_iter()
        .find(|item| item.name == "chrome")
        .expect("本机需要 Chrome");
    let summary = run_project(
        RunOptions {
            mode: super::RunMode::Run,
            project: PathBuf::from("/Users/liu/company/zjs/workspace/WebProject/test/xhhp-front"),
            specs: vec!["cypress/e2e/login-explore-r16.cy.js".into()],
            overrides: Default::default(),
            browser: PathBuf::from(browser.path),
            headless: true,
            ignore_certificate_errors: false,
            viewport: None,
            base_url: Some("http://127.0.0.1:8888".into()),
            stop: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            page: None,
            until: None,
            hold: None,
        },
        &|event| {
            if event.status != "passed" && event.status != "running" {
                println!("{} {} {} {}", event.phase, event.test, event.command, event.detail);
            }
        },
    )
    .unwrap();
    assert_eq!(summary.failed, 0, "{summary:?}");
}

#[test]
fn stops_at_the_chosen_command_and_keeps_the_browser() {
    let browser = browsers()
        .into_iter()
        .find(|item| item.name == "chrome")
        .expect("本机需要 Chrome");
    let port = free_port().unwrap();
    let hold = Arc::new(super::LiveSession::new());
    let commands = Mutex::new(Vec::new());
    let summary = run_project(
        RunOptions {
            mode: super::RunMode::Run,
            project: example_project().unwrap(),
            specs: vec!["cypress/e2e/home.cy.js".into()],
            overrides: Default::default(),
            browser: PathBuf::from(browser.path),
            headless: true,
            ignore_certificate_errors: false,
            viewport: None,
            base_url: Some(format!("http://127.0.0.1:{port}")),
            stop: Arc::new(AtomicBool::new(false)),
            pid: Arc::new(Mutex::new(None)),
            page: None,
            until: Some(super::Until {
                spec: "cypress/e2e/home.cy.js".into(),
                test: "厨房 / 展示标题".into(),
                command: 1,
            }),
            hold: Some(Arc::clone(&hold)),
        },
        &|event| {
            if event.phase == "command" && event.status == "passed" {
                commands.lock().expect("commands").push(event.command.clone());
            }
        },
    )
    .unwrap();
    assert_eq!(
        commands.lock().expect("commands").as_slice(),
        ["visit \"/\""],
        "{summary:?}"
    );
    assert_eq!(summary.passed, 0);
    assert_eq!(summary.failed, 0);
    assert_eq!(summary.tests.len(), 1);
    assert_eq!(summary.tests[0].status, "pinned");
    hold.clear();
}

#[test]
fn nested_queue_uses_one_snapshot_and_stops_at_each_command_boundary() {
    use serde_json::{json, Value};
    use std::sync::atomic::Ordering;
    struct Tasks(Mutex<Vec<Value>>);
    impl super::TaskRunner for Tasks {
        fn execute(
            &self,
            name: &str,
            arg: Option<Value>,
            ms: Option<u64>,
            _: &mut dyn FnMut() -> Result<(), String>,
        ) -> Result<Value, String> {
            self.0.lock().unwrap().push(json!([name, arg, ms]));
            if name == "bad" {
                return Err("task failed".into());
            }
            Ok(json!({"result":name}))
        }
    }
    let source = r#"it('nested',()=>{
        cy.window().then(w=>{
            cy.task('outer','first='+w.location.pathname,{timeout:35})
            cy.then(()=>{cy.task('middle',true)})
            return cy.task('last','second='+w.location.pathname)
        }).its('result').should('eq','last')
    })"#;
    for mode in ["run", "fail", "pin", "stop", "assert"] {
        let script = match mode {
            "fail" => source.replace("'middle'", "'bad'"),
            "assert" => source.replace(
                "return cy.task",
                "expect(w.location.pathname).to.eq('/missing');cy.task",
            ),
            _ => source.to_string(),
        };
        let case = crate::spec::parse_with_tasks(&script).unwrap().remove(0);
        let calls = Tasks(Mutex::new(vec![]));
        let stop = Arc::new(AtomicBool::new(false));
        let mut read = false;
        let mut session = super::ChromeSession::from_script(
            Box::new(move |expression| {
                assert_eq!(expression, "location.pathname");
                assert!(!read, "queued tasks may not re-read a changed location");
                read = true;
                Ok(json!("/ready"))
            }),
            stop.clone(),
            Arc::new(Mutex::new(None)),
        );
        let events = Mutex::new(vec![]);
        let report = |e: super::RunEvent| {
            if e.command.starts_with("task ") {
                if mode == "stop" && e.status == "passed" {
                    stop.store(true, Ordering::SeqCst);
                }
                events.lock().unwrap().push((e.id, e.command, e.status));
            }
        };
        let mut limit = (mode == "pin").then_some(super::StopAt { left: 2 });
        let mut ctx = super::CommandContext {
            tasks: Some(&calls),
            ..Default::default()
        };
        let result = super::exec_chain(
            &mut session,
            "",
            &case.commands[0],
            "spec",
            "case",
            &stop,
            &report,
            &mut 1,
            &mut limit,
            &mut ctx,
        );
        let mut expected = vec![json!(["outer", "first=/ready", 35])];
        match mode {
            "run" => {
                assert!(result.is_ok());
                expected.extend([
                    json!(["middle", true, null]),
                    json!(["last", "second=/ready", null]),
                ]);
            }
            "fail" => {
                assert!(
                    matches!(result,Err(super::StepError::Failed(reason)) if reason=="task failed")
                );
                expected.push(json!(["bad", true, null]));
            }
            "pin" => assert!(matches!(result, Err(super::StepError::Pinned))),
            "stop" => assert!(matches!(result, Err(super::StepError::Stopped))),
            _ => {
                assert!(matches!(result, Err(super::StepError::Failed(_))));
                expected.clear();
            }
        }
        assert_eq!(*calls.0.lock().unwrap(), expected, "{mode}");
        let events = events.into_inner().unwrap();
        assert_eq!(events.len(), 2 * expected.len());
        for (pair, item) in events.chunks_exact(2).zip(expected) {
            assert_eq!(pair[0].0, pair[1].0);
            assert_eq!(pair[0].1, format!("task {}", item[0]));
            assert_eq!(pair[0].2, "running");
            assert_eq!(
                pair[1].2,
                if item[0] == "bad" { "failed" } else { "passed" }
            );
        }
    }
}

#[test]
fn request_capture_projections_preserve_start_order_and_cancel_tasks_in_browsers() {
    run_fixture(r#"<!doctype html><button id=batch onclick=sendEntries()>send</button><span id=done></span>
    <button id=read onclick="fetch('/items.json?id=live')">read</button>
    <script>async function sendEntries(){for(const [kind,value] of [['A',{id:1,active:false,empty:null}],['skip',null],['A',{id:2,active:true,empty:null}]])
    await fetch('/entries?kind='+kind+'&current='+value?.id,{method:'POST',body:JSON.stringify(value)});document.querySelector('#done').textContent='done'}</script>"#, r#"
        it('projects query and body at request start and preserves missing fields',()=>{
            const seen=[]
            cy.intercept('POST','/entries*',r=>{
                if(String(r.query.kind)==='A') seen.push({id:r.body.id,current:String(r.query.current),active:r.body.active,empty:r.body.empty,missing:r.body.missing})
                r.reply({body:{}})
            }).as('entries')
            cy.visit('/')
            cy.get('#batch').click()
            cy.get('#done').should('have.text','done')
            cy.get('@entries.all').should('have.length',3)
            cy.then(()=>{
                cy.task('echo','ids='+JSON.stringify(seen.map(r=>r.id))).should('eq','ids=[1,2]')
                expect(seen).to.deep.equal([{id:1,current:'1',active:false,empty:null},{id:2,current:'2',active:true,empty:null}])
                expect(seen[0].missing).to.be.undefined
                expect(seen[1].empty).to.be.null
                expect(seen[seen.length - 1].id).to.eq(2)
            })
        })
        it('scalar String histories preserve query order',()=>{
            const seen=[]
            cy.intercept('POST','/entries*',r=>{seen.push(String(r.query.current));r.reply({body:{}})})
            cy.visit('/')
            cy.get('#batch').click()
            cy.get('#done').should('have.text','done')
            cy.then(()=>{
                cy.task('echo','current='+JSON.stringify(seen)).should('eq','current=["1","undefined","2"]')
                expect(seen).to.deep.equal(['1','undefined','2'])
                expect(seen).to.include('1')
            })
        })
        it('latest object capture replaces the previous object',()=>{
            let q=null
            cy.intercept('POST','/entries*',r=>{
                if(String(r.query.kind)==='A') q={id:r.body.id,missing:r.body.missing}
                r.reply({body:{}})
            })
            cy.visit('/')
            cy.get('#batch').click()
            cy.get('#done').should('have.text','done')
            cy.then(()=>{expect(q.id).to.eq(2);expect(q.missing).to.be.undefined})
        })
        it('listener projections preserve the real response',()=>{
            const seen=[]
            cy.intercept('GET','/items.json*',r=>{seen.push({id:r.query.id})}).as('real')
            cy.visit('/')
            cy.get('#read').click()
            cy.wait('@real').its('response.body.rows.0.id').should('eq',42)
            cy.then(()=>{
                cy.task('echo','real='+JSON.stringify(seen)).should('eq','real=[{"id":"live"}]')
                expect(seen).to.deep.equal([{id:'live'}])
            })
        })
        it('wrong projected value fails before a queued task',()=>{
            const seen=[]
            cy.intercept('POST','/entries*',r=>{
                if(String(r.query.kind)==='A') seen.push({id:r.body.id})
                r.reply({body:{}})
            })
            cy.visit('/')
            cy.get('#batch').click()
            cy.get('#done').should('have.text','done')
            cy.then(()=>{cy.task('never','projected='+JSON.stringify(seen));expect(seen[0].id).to.eq(99)})
        })
        it('an absent intermediate body field fails instead of becoming undefined',()=>{
            const seen=[]
            cy.intercept('POST','/entries*',r=>{seen.push({id:r.body.row.id});r.reply({body:{}})})
            cy.visit('/')
            cy.get('#batch').click()
            cy.get('#done').should('have.text','done')
            cy.then(()=>{cy.task('never','invalid path='+JSON.stringify(seen));expect(seen.length).to.eq(3)})
        })
    "#, 4, &["属性 seen.0.id 不满足 eq", "中间字段不存在或为 null"], Some(&Echo));
}

#[test]
fn request_arrays_preserve_order_types_and_missing_values_in_browsers() {
    run_fixture(r#"<!doctype html><button id=batch onclick=sendEntries()>send</button><span id=done></span>
    <script>async function sendEntries(){for(const body of [{id:1,kind:'A',value:null},{id:2,kind:'B'},{id:3,kind:'A',value:false}])
    await fetch('/entries',{method:'POST',body:JSON.stringify(body)});document.querySelector('#done').textContent='done'}</script>"#, r#"
        it('filters and projects the same captured history',()=>{
            const seen=[]
            cy.intercept('POST','/entries',r=>{seen.push(r.body);r.reply({body:{}})})
            cy.visit('/')
            cy.get('#batch').click()
            cy.get('#done').should('have.text','done')
            cy.then(()=>{
                const selected=seen.filter(r=>r.kind==='A').map(r=>({id:r.id,kind:String(r.kind),missing:r.missing}))
                const kinds=seen.map(r=>r.kind)
                const last=selected[selected.length - 1]
                cy.task('echo','rows='+JSON.stringify(selected)).should('eq','rows=[{"id":1,"kind":"A"},{"id":3,"kind":"A"}]')
                expect(selected).to.deep.equal([{id:1,kind:'A'},{id:3,kind:'A'}])
                expect(last.id).to.eq(3)
                expect(kinds).to.have.members(['A','A','B'])
                expect(seen.filter(r=>r.value != null).length).to.eq(1)
                expect(seen.filter(r=>r.kind !== 'A')[0].id).to.eq(2)
                expect(seen.filter(r=>r.kind==='A')[seen.filter(r=>r.kind==='A').length - 1].id).to.eq(3)
            })
        })
        it('undefined is distinct from null even after mapping',()=>{
            const seen=[]
            cy.intercept('POST','/entries',r=>{seen.push(r.body);r.reply({body:{}})})
            cy.visit('/')
            cy.get('#batch').click()
            cy.get('#done').should('have.text','done')
            cy.then(()=>{
                const values=seen.map(r=>r.value)
                const strings=values.map(v=>String(v))
                const filtered=values.filter(v=>v !== null)
                cy.task('echo','values='+JSON.stringify(values)).should('eq','values=[null,null,false]')
                expect(values[0]).to.be.null
                expect(values[1]).to.be.undefined
                expect(values[2]).to.eq(false)
                expect(strings).to.deep.equal(['null','undefined','false'])
                expect(filtered[0]).to.be.undefined
                expect(filtered[1]).to.eq(false)
                expect(values.filter(v=>v != null).length).to.eq(1)
            })
        })
        it('empty selection yields undefined at the last index',()=>{
            const seen=[]
            cy.intercept('POST','/entries',r=>{seen.push(r.body);r.reply({body:{}})})
            cy.visit('/')
            cy.get('#batch').click()
            cy.get('#done').should('have.text','done')
            cy.then(()=>{
                const empty=seen.filter(r=>r.kind==='X')
                const last=empty[empty.length - 1]
                cy.task('echo','rows='+JSON.stringify(empty)).should('eq','rows=[]')
                expect(last).to.be.undefined
                expect(empty).to.deep.equal([])
            })
        })
        it('map and later nested requests share one initial snapshot',()=>{
            const seen=[]
            cy.intercept('POST','/entries',r=>{seen.push(r.body);r.reply({body:{}})})
            cy.visit('/')
            cy.get('#batch').click()
            cy.get('#done').should('have.text','done')
            cy.then(()=>{
                const ids=seen.map(r=>r.id)
                cy.task('echo','ids='+JSON.stringify(ids)).should('eq','ids=[1,2,3]')
                cy.get('#batch').click()
                cy.wait(200)
                cy.task('echo','still='+JSON.stringify(ids))
                expect(seen.length).to.eq(3)
            }).should('eq','still=[1,2,3]')
            cy.then(()=>{expect(seen.length).to.eq(6)})
        })
        it('wrong projection cancels queued tasks',()=>{
            const seen=[]
            cy.intercept('POST','/entries',r=>{seen.push(r.body);r.reply({body:{}})})
            cy.visit('/')
            cy.get('#batch').click()
            cy.get('#done').should('have.text','done')
            cy.then(()=>{
                const selected=seen.filter(r=>r.kind==='A').map(r=>({id:r.id}))
                cy.task('never','rows='+JSON.stringify(selected))
                expect(selected).to.deep.equal([{id:1},{id:2}])
            })
        })
        it('mapped undefined does not compare equal to a null member',()=>{
            const seen=[]
            cy.intercept('POST','/entries',r=>{seen.push(r.body);r.reply({body:{}})})
            cy.visit('/')
            cy.get('#batch').click()
            cy.get('#done').should('have.text','done')
            cy.then(()=>{expect(seen.filter(r=>r.kind==='B').map(r=>r.value)).to.include(null)})
        })
        it('empty last item cannot supply a property',()=>{
            const seen=[]
            cy.intercept('POST','/entries',r=>{seen.push(r.body);r.reply({body:{}})})
            cy.visit('/')
            cy.then(()=>{
                const last=seen[seen.length - 1]
                expect(last.id).to.be.undefined
            })
        })
        it('mapped undefined does not compare equal to a null array',()=>{
            const seen=[]
            cy.intercept('POST','/entries',r=>{seen.push(r.body);r.reply({body:{}})})
            cy.visit('/')
            cy.get('#batch').click()
            cy.get('#done').should('have.text','done')
            cy.then(()=>{expect(seen.filter(r=>r.kind==='B').map(r=>r.value)).to.deep.equal([null])})
        })
    "#, 4, &["不满足 deep.equal", "数组成员不满足 include", "中间字段为 undefined", "不满足 deep.equal"], Some(&Echo));
}

#[test]
fn document_start_errors_and_array_limits_stop_the_queue() {
    run_fixture(r#"<!doctype html><main></main><script>
        if(localStorage.getItem('config')) JSON.parse(localStorage.getItem('config'))
        fetch('/items.json')
        document.querySelector('main').innerHTML='<i></i>'.repeat(1001)
    </script>"#, r#"
        it('static response distinguishes omitted keys from null',()=>{
            cy.intercept('GET','/items.json',{body:{row:{missing:undefined,empty:null}}}).as('items')
            cy.visit('/')
            cy.wait('@items').then(r=>{
                expect(r.response.body.row.missing).to.be.undefined
                expect(r.response.body.row.empty).to.be.null
            })
            cy.window().then(w=>{w.localStorage.setItem('config','{}')})
            cy.getLocalStorage('config').should('eq','{}')
            cy.visit('/')
            cy.window().then(w=>{expect(w.document.querySelectorAll('i').length).to.eq(1001)})
        })
        it('uncaught application error on the next visit',()=>{
            cy.visit('/')
            cy.window().then(w=>{w.localStorage.setItem('config','{broken')})
            cy.visit('/')
            cy.task('never','ran')
        })
        it('does not truncate arrays and then pass',()=>{
            cy.clearLocalStorage('config')
            cy.visit('/')
            cy.window().then(w=>{
                const rows=Array.from(w.document.querySelectorAll('i'))
                cy.task('never','count='+rows.length)
                expect(rows.length).to.eq(1000)
            })
        })
        it('native NodeList iteration has the same bound',()=>{
            cy.visit('/')
            cy.window().then(w=>{
                const out=[]
                w.document.querySelectorAll('i').forEach(n=>out.push(n.textContent))
                cy.task('never','ran')
            })
        })
        it('NodeList still does not have array methods',()=>{
            cy.visit('/')
            cy.window().then(w=>{
                const out=w.document.querySelectorAll('missing').map(n=>n.textContent)
                cy.task('never','ran')
            })
        })
    "#, 1, &["页面未捕获异常：SyntaxError", "节点数组超过 1000 项", "节点遍历超过 1000 项", "方法与读取类型不匹配：map"], Some(&Echo));
}

#[test]
fn v6_storage_and_explicit_error_policy_preserve_failures_in_browsers() {
    struct PolicyTasks;
    impl super::TaskRunner for PolicyTasks {
        fn execute(&self, name: &str, _: Option<serde_json::Value>, _: Option<u64>, _: &mut dyn FnMut() -> Result<(), String>) -> Result<serde_json::Value, String> {
            assert_eq!(name, "fail", "a failed command must stop later tasks");
            Err("intentional task failure".into())
        }
    }
    let details = run_fixture(r#"<!doctype html><main>before</main><section><i>A</i><i>B</i></section><script>
        const node=document.querySelector('section')
        node.__vue__={node};node.__vue__.self=node.__vue__
        if(localStorage.getItem('broken')) JSON.parse(localStorage.getItem('broken'))
        document.querySelector('main').textContent='ready'
    </script>"#, r#"
        function theme(value) {
            cy.window().then(w=>{w.localStorage.setItem('theme',JSON.stringify(value))})
        }
        function section() { return cy.get('section') }
        function names() {
            return section().then(s=>{
                const list=Array.from(s[0].querySelectorAll('i'))
                const out=[]
                s[0].querySelectorAll('i').forEach((n,i,all)=>{out.push({name:n.textContent,index:i,count:all.length})})
                return {first:list[0].textContent,rows:out}
            })
        }
        it('static helper storage stays typed and operations respect order',()=>{
            cy.visit('/')
            theme({banner:'图片',enabled:false})
            cy.getLocalStorage('theme').should('eq','{"banner":"图片","enabled":false}')
            theme([1,2])
            cy.getLocalStorage('theme').should('eq','[1,2]')
            theme(null)
            cy.getLocalStorage('theme').should('eq','null')
            const key='session'
            cy.window().then(w=>{w.sessionStorage.setItem(key,'stored')})
            cy.getSessionStorage('session').should('eq','stored')
            cy.window().then(w=>{w.sessionStorage.removeItem('session')})
            cy.getSessionStorage('session').should('be.null')
            cy.setSessionStorage('second','2')
            cy.window().then(w=>{w.sessionStorage.clear()})
            cy.getSessionStorage('second').should('be.null')
            cy.window().then(w=>{w.localStorage.removeItem('theme')})
            cy.getLocalStorage('theme').should('be.null')
            cy.setLocalStorage('other','value')
            cy.window().then(w=>{w.localStorage.clear()})
            cy.getLocalStorage('other').should('be.null')
            names().then(data=>{
                expect(data.first).to.eq('A')
                expect(data.rows).to.deep.equal([{name:'A',index:0,count:2},{name:'B',index:1,count:2}])
            })
        })
        it('only explicit false allows a startup exception with evidence',()=>{
            cy.visit('/')
            cy.setLocalStorage('broken','{private-broken-value')
            cy.on('uncaught:exception',()=>false)
            cy.visit('/')
            cy.get('main').should('have.text','before')
            cy.clearLocalStorage('broken')
        })
        it('ignoring an application error still fails the test assertion',()=>{
            cy.visit('/')
            cy.setLocalStorage('broken','{broken')
            cy.on('uncaught:exception',err=>{return false})
            cy.visit('/')
            cy.wrap(1).then(v=>{expect(v).to.eq(2);cy.task('never','ran')})
        })
        it('a new case resets the ignore policy',()=>{
            cy.clearLocalStorage('broken')
            cy.visit('/')
            cy.setLocalStorage('broken','{broken')
            cy.visit('/')
            cy.task('never','ran')
        })
        it('ignoring page errors does not swallow a task failure',()=>{
            cy.clearLocalStorage('broken')
            cy.on('uncaught:exception',()=>false)
            cy.visit('/')
            cy.task('fail',null)
            cy.task('never','ran')
        })
    "#, 2, &["不满足 eq", "页面未捕获异常：SyntaxError", "intentional task failure"], Some(&PolicyTasks));
    assert!(details.iter().any(|d| d.contains("忽略页面异常：SyntaxError")), "{details:?}");
    assert!(details.iter().all(|d| !d.contains("private-broken-value")));
}

#[test]
fn array_queries_share_a_snapshot_and_cancel_tasks_on_mismatch() {
    run_fixture(r#"<!doctype html><meta charset=utf-8>
        <section>评估<button disabled> Go </button><i>A    B</i><i></i><i>A B</i></section>
        <section>问卷<button>Go</button></section><section>评估</section>"#, r#"
        it('document array checks without tasks',()=>{
            cy.visit('/')
            cy.window().then(w=>{
                const list=w.document.querySelectorAll('section')
                const cards=Array.from(list)
                const first=cards.find(c=>(c.textContent||'').includes('评估'))
                const absent=cards.find(c=>c.textContent==='none')
                const enabled=first ? !!first.querySelector('button:disabled') : false
                const missing=absent ? !!absent.querySelector('button') : false
                const html=w.document.body.innerHTML || ''
                expect(html.includes('问卷')).to.eq(true)
                expect(cards.filter(c=>c.textContent.includes('评估')).length).to.eq(2)
                expect(cards.some(c=>c.textContent==='评估')).to.eq(true)
                expect(cards.every(c=>c.textContent.includes('评估'))).to.eq(false)
                expect(absent).to.be.undefined
                expect(enabled).to.eq(true)
                expect(missing).to.not.eq(enabled)
                expect(cards.length).to.eq(list.length)
            })
        })
        it('keeps duplicates and empty entries, slice affects only the log',()=>{
            cy.visit('/')
            cy.get('section').first().then(c=>{
                const cells=[]
                c.find('i').each((i,el)=>cells.push((el.textContent || '').replace(/\s+/g,' ').trim()))
                const nodes=Array.from(c[0].querySelectorAll('i'))
                const names=nodes.map(n=>(n.textContent||'').trim())
                const first=nodes[0].textContent
                cy.task('echo','rows='+JSON.stringify(cells.map(t=>t.slice(0,1))))
                expect(cells).to.deep.equal(['A B','','A B'])
                expect(cells).to.have.members(['A B','A B',''])
                expect(cells.length).to.eq(nodes.length)
                expect(cells.includes('A B')).to.eq(true)
                expect(names[0]).to.eq('A    B')
                expect(first).to.not.eq(nodes[2].textContent)
            }).should('eq','rows=["A","","A"]')
        })
        it('different cards fail before dispatch',()=>{
            cy.visit('/')
            cy.window().then(win=>{
                const cards=Array.from(win.document.querySelectorAll('section'))
                const a=cards.find(c=>(c.textContent || '').includes('评估'))
                const b=cards.find(c=>(c.textContent || '').includes('问卷'))
                const left=a ? !!a.querySelector('button:disabled') : false
                const right=b ? !!b.querySelector('button:disabled') : false
                cy.task('never','a='+left+' b='+right)
                expect(cards.length).to.eq(3)
                expect(right).to.eq(left)
            })
        })
        it('missing parent is not an empty list',()=>{
            cy.visit('/')
            cy.window().then(w=>{
                const absent=Array.from(w.document.querySelectorAll('aside')).find(c=>c.textContent==='X')
                expect(absent.querySelector('button')).to.be.null
            })
        })
    "#, 2, &["第 2 条 expect：实际为 false，期望 eq left（true）", "未找到原生节点"], Some(&Echo));
}

#[test]
fn scoped_dom_and_nested_tasks_in_browsers() {
    let details = run_fixture(
        r#"<!doctype html><meta charset=utf-8>
        <section><button onclick="document.title='wrong'">Go</button></section>
        <section id=card><input value="original"><i>pending</i>
        <button disabled>Stop</button><button class="main" data-id="7" onclick="document.querySelector('i').textContent+='!'"> Go </button>
        <button onclick="document.title='other'">Go</button></section>"#,
        r#"
        it('scoped selectors, attributes and native clicks',()=>{
            cy.visit('/')
            cy.get('#card').then(c=>{
                expect(c[0].querySelector('input').value).to.eq('original')
                expect(c.find('button').length).to.be.gte(3)
                expect(c.find('button').eq(1).attr('data-id')).to.eq('7')
                expect(c.find('button').last().attr('data-id')).to.be.undefined
                expect(c.find('button').filter('.main').hasClass('main')).to.eq(true)
                expect(c.find('input').val()).to.eq('original')
                expect(c.find('input').css('display')).to.eq('inline-block')
                expect(c.html()).to.include('pending')
            })
            cy.get('#card').then(c=>{
                const b=Array.from(c[0].querySelectorAll('button')).find(el=>(el.textContent||'').trim()==='Go')
                cy.task('echo','present='+!!b)
                expect(b).to.not.be.undefined
                if(b){ b.click(); b.click() }
            }).should('eq','present=true')
            cy.get('#card').then(c=>{const buttons=c.find('button'); if(buttons.length>=2) buttons[1].click()})
            cy.get('#card').then(c=>{const b=c[0].querySelector('button');if(b)b.click()})
            cy.get('#card').then(c=>{const b=c[0].querySelector('missing');if(b)b.click()})
            cy.get('i').should('have.text','pending!!!')
            cy.title().should('eq','')
        })
        it('nested DOM edits leave prepared task arguments unchanged',()=>{
            cy.visit('/')
            cy.get('#card').then(c=>{
                const input=c[0].querySelector('input')
                cy.task('echo','first='+JSON.stringify(input ? input.value : null)).should('eq','first="original"')
                cy.get('input').clear().type('new')
                cy.get('input').then(other=>{cy.task('echo','inner='+other.val())}).should('eq','inner=new')
                cy.task('echo','second='+input.value)
            }).should('eq','second=original')
            cy.location('pathname').then(p=>cy.task('echo','path='+p)).should('eq','path=/')
            cy.task('echo',{items:[{active:false}]}).then(result=>{
                cy.task('echo', result.items).its('0.active').should('eq',false)
                expect(result.items[0].active).to.eq(false)
                return cy.task('echo', result.items[0].active)
            }).should('eq',false)
        })
        it('missing required target cancels the queue',()=>{
            cy.visit('/')
            cy.get('#card').then(c=>{
                const b=c[0].querySelector('.missing')
                cy.task('never','found='+!!b)
                expect(b).to.not.be.null
                if(b)b.click()
            })
        })
    "#,
        2,
        &["第 1 条 expect"],
        Some(&Echo),
    );
    for expected in ["已调用原生 click() 2 次", "目标已禁用", "条件未满足"] {
        assert!(details.iter().any(|d| d.starts_with(expected)), "{details:?}");
    }
}

#[test]
fn v5_plans_compute_dynamic_responses_and_local_collections_in_browsers() {
    struct Echo;
    impl super::TaskRunner for Echo {
        fn execute(&self,name:&str,arg:Option<serde_json::Value>,_:Option<u64>,_:&mut dyn FnMut()->Result<(),String>)->Result<serde_json::Value,String>{
            assert_ne!(name,"never","断言失败不能调用任务");Ok(arg.unwrap_or(serde_json::Value::Null))
        }
    }
    run_fixture(r#"<!doctype html><ul><li>x</li><li>xy</li><li>z</li><li>xy</li></ul>
    <button id=send onclick=sendEntries()>send</button><pre id=result></pre>
    <button id=native onclick="const start=performance.now();const image=new Image();image.onerror=()=>{document.querySelector('#native-result').textContent=String(performance.now()-start>=40)};image.src='/native?n=2';document.body.append(image)">native</button><pre id=native-result></pre>
    <script>async function sendEntries(){try{document.querySelector('#result').textContent='start';let r=await fetch('/entries?current=2&size=3');let v=await r.json();document.querySelector('#result').textContent=JSON.stringify(v)}catch(e){document.querySelector('#result').textContent=e.message}}</script>"#,r#"
        const Row=(id,name)=>({id,name})
        function tail(xs){const last=xs[xs.length-1];return last?last.name:'empty'}
        function readRows(cb){return cy.window().then(w=>{const rows=Array.from(w.document.querySelectorAll('li'));const extra=[];cb(rows,extra)})}
        function elements(){return cy.get('ul')}
        function inspect(target,label){target.then(c=>{let count=0;c.find('li').each((i,n)=>{count=count+1});expect(count).to.eq(4);cy.task('echo',label+count)})}
        it('dynamic Number arithmetic and Array.from are read at request start',()=>{
            const seen=[]
            cy.intercept('GET','/entries*',req=>{
                seen.push(req.query)
                const page=Number(req.query.current)
                const size=Number(req.query.size)
                const records=Array.from({length:size},(_,i)=>Row((page-1)*size+i+1,'row'+i))
                req.reply({body:{records,total:records.length}})
            }).as('rows')
            cy.visit('/')
            cy.get('#send').click()
            cy.get('#result').should('contain','row2')
            cy.wait('@rows').its('response.body.records.0.id').should('eq',4)
            cy.then(()=>{
                const last=seen[seen.length-1]
                if(last){expect(['1','2'].includes(last.current)).to.eq(true)}
                cy.task('echo','length='+(last&&last.current?last.current.length:0))
            })
        })
        it('let each updates the last match and retains empty fallback',()=>{
            cy.visit('/')
            cy.get('ul').then(c=>{
                const items=c.find('li')
                let found=''
                items.each((i,el)=>{const t=el.textContent||'';if(t.length===2&&t.includes('x'))found=t})
                cy.task('echo','found='+found)
                expect(found).to.eq('xy')
                let empty='none'
                c.find('.absent').each((i,n)=>{empty=n.textContent})
                expect(empty).to.eq('none')
            })
        })
        it('pure helper callbacks and local arrow helpers yield typed values',()=>{
            cy.visit('/')
            cy.window().then(w=>{
                const count=(sel)=>w.document.querySelectorAll(sel).length
                const rows=Array.from(w.document.querySelectorAll('li')).map(n=>({name:(n.textContent||'').trim()}))
                expect(count('li')).to.eq(4)
                expect(tail(rows)).to.eq('xy')
                cy.task('echo','tail='+tail(rows)+' count='+count('li'))
            })
        })
        it('conditional assertions skip inactive paths and retain types',()=>{
            cy.visit('/')
            cy.get('ul').then(c=>{
                let last=null
                c.find('li').each((i,n)=>{if(n.textContent==='xy')last=n})
                expect(last?last.textContent:'missing').to.eq('xy')
                if(c.find('.absent').length){expect(last.missing.path).to.eq('never')}
                const values=[null,false,0,'']
                expect(values.filter(v=>v!==null)).to.deep.equal([false,0,''])
                cy.task('echo','done='+values.length)
            })
        })
        it('native resource replies use the same response plan and delay',()=>{
            cy.intercept('GET','/native*',req=>{
                const n=Number(req.query.n)
                const rows=Array.from({length:n},(_,i)=>Row(i+1,'native'+i))
                req.reply({body:{rows},delay:50,statusCode:201})
            }).as('native')
            cy.visit('/')
            cy.get('#native').click()
            cy.wait('@native').its('response.statusCode').should('eq',201)
            cy.get('@native.all').should('have.length',1)
            cy.get('#native-result').should('have.text','true')
        })
        it('higher order callbacks and command helper parameters preserve values',()=>{
            cy.visit('/')
            readRows((rows)=>{
                expect(rows.length).to.eq(4)
                cy.task('echo','first='+rows[0].textContent)
            })
            inspect(elements(),'items=')
        })
        it('returns a computed scalar and keeps user JSON separate from interpreter values',()=>{
            cy.visit('/')
            cy.get('ul').then(c=>{let count=0;c.find('li').each((i,n)=>{count=count+1});return count}).should('eq',4)
            cy.get('ul').then(c=>{
                const value={builtin:'Array',collection:true,lambda:true,nodes:[1,2]}
                const items=[value]
                expect(items[0]).to.eq(value)
                expect(items).to.include(value)
                expect(items).to.not.include({builtin:'Array',collection:true,lambda:true,nodes:[1,2]})
                expect(value.nodes).to.deep.equal([1,2])
                expect(value).to.not.eq({builtin:'Array',collection:true,lambda:true,nodes:[1,2]})
                cy.task('echo','tag='+JSON.stringify(value))
            })
        })
        it('empty collections arithmetic bounded dates and undefined retain their types',()=>{
            cy.visit('/')
            cy.get('ul').then(c=>{
                let total=0
                c.find('li').each((i,n)=>{total=total+1})
                const empty=[]
                expect(empty.some(n=>true)).to.eq(false)
                expect(empty.every(n=>false)).to.eq(true)
                expect(Number(' 2e1 ')+total).to.eq(24)
                expect(Number(null)).to.eq(0)
                const dates=['2026-12-29','x2026-12-29','202x-12-29','12345-']
                expect(dates.filter(t=>/^\d{4}-/.test(t))).to.deep.equal(['2026-12-29'])
                const max=Array.from({length:1000},(_,i)=>i)
                expect(max[999]).to.eq(999)
                expect(Array.from({length:0},(_,i)=>i)).to.deep.equal([])
                cy.task('echo','total='+total)
            })
            cy.get('ul').then(c=>{const v=[];return v[0]}).then(value=>{
                const values=[value]
                expect(values[0]).to.be.undefined
                expect(values).to.include(undefined)
                expect(values).to.not.include(null)
                cy.task('echo','undefined='+String(values[0]))
            })
        })
        it('separate captures and counts share one immutable observation',()=>{
            const first=[]
            const second=[]
            let count=0
            cy.intercept('GET','/entries*',req=>{
                first.push(req.query)
                second.push({current:req.query.current})
                count++
                req.reply({body:{ok:true}})
            }).as('entries')
            cy.visit('/')
            cy.get('#send').click()
            cy.wait('@entries')
            cy.then(()=>{
                const rows=first.filter(q=>q.current==='2'||true)
                const last=rows[second.length-1]
                expect(last.current).to.eq(second[0].current)
                expect(rows[rows.length-2]).to.be.undefined
                cy.task('echo','count='+count+' current='+last.current)
            })
            cy.window().then(w=>{
                expect(count).to.eq(1)
                expect(w.location.pathname).to.eq('/')
                cy.task('echo','count='+count+' path='+w.location.pathname+' hash='+w.location.hash)
            })
        })
        it('failed conditional checks cancel all prepared tasks',()=>{
            cy.visit('/')
            cy.get('ul').then(c=>{
                let found=''
                c.find('li').each((i,n)=>{if(n.textContent==='xy')found=n.textContent})
                cy.task('never','found='+found)
                if(found){expect(found).to.eq('wrong')}
            })
        })
        it('undefined array members do not equal null',()=>{
            cy.visit('/')
            cy.get('ul').then(c=>{
                const rows=Array.from(c[0].querySelectorAll('li')).map(n=>({text:n.textContent}).missing)
                expect(rows).to.deep.equal([null,null,null,null])
                cy.task('never','rows='+JSON.stringify(rows))
            })
        })
        it('wrong precedence cannot coerce an invalid comparison to a pass',()=>{
            cy.visit('/')
            cy.get('ul').then(c=>{const value='n='+c.length>0&&true;expect(value).to.eq(true);cy.task('never',value)})
        })
        it('unsafe arithmetic stops before dispatch',()=>{
            cy.visit('/')
            cy.get('ul').then(c=>{const value=1/0;expect(value).to.eq(0);cy.task('never',value)})
        })
        it('oversized computed arrays are never truncated',()=>{
            cy.visit('/')
            cy.get('ul').then(c=>{const values=Array.from({length:1001},(_,i)=>i);expect(values.length).to.eq(1000);cy.task('never',values)})
        })
        it('wrong input types cannot be used as selectors',()=>{
            cy.visit('/')
            cy.window().then(w=>{const count=sel=>w.document.querySelectorAll(sel).length;expect(count(1)).to.eq(0);cy.task('never','x')})
        })
        it('conditional aliases cannot mutate an input snapshot',()=>{
            cy.wrap([1]).then(input=>{
                let values=[]
                if(input.length){values=input}
                values.push(2)
                expect(input.length).to.eq(2)
                cy.task('never','modified')
            })
        })
    "#,9,&["期望 eq wrong","deep.equal","关系比较需要同类型","安全整数","Array.from 长度必须为 0..1000","DOM 查询需要文本参数","只能修改本回调创建的局部数组"],Some(&Echo));
}

#[test]
fn v6_dynamic_storage_vue_and_bounded_actions_in_browsers() {
    struct Tasks;
    impl super::TaskRunner for Tasks {
        fn execute(&self, name:&str, value:Option<serde_json::Value>, _:Option<u64>, _: &mut dyn FnMut()->Result<(),String>)->Result<serde_json::Value,String>{
            assert_eq!(name,"echo","failed assertions must cancel queued tasks");
            Ok(value.unwrap_or(serde_json::Value::Null))
        }
    }
    run_fixture(r#"<!doctype html><input><button>go</button><output>idle</output><main>component</main><script>
        const input=document.querySelector('input'),out=document.querySelector('output');
        input.addEventListener('input',()=>out.textContent=input.value);
        document.querySelector('button').onclick=()=>out.textContent+='!';
        const child={$children:[],timer:9,systemTime:'clock',loginForm:{name:'Alice'},handleSizeChange(n){this.timer=n}};
        const parent={$children:[child],$options:{name:'root'}};child.$parent=parent;
        document.querySelector('main').__vue__=parent;
    </script>"#,r#"
        function component(){return cy.window().then(w=>{
            const queue=[w.document.querySelector('main').__vue__]
            while(queue.length){const vm=queue.shift();if(typeof vm.handleSizeChange==='function')return vm;queue.push(...vm.$children)}
        })}
        it('dynamic storage reads and writes retain JSON types',()=>{
            cy.visit('/')
            cy.window().then(w=>{
                const key=w.location.pathname
                w.localStorage.setItem(key,JSON.stringify({ready:true,n:2}))
                const value=JSON.parse(w.localStorage.getItem(key))
                expect(value.ready).to.eq(true)
                w.sessionStorage.setItem(key,String(value.n))
                expect(w.sessionStorage.getItem(key)).to.eq('2')
                w.localStorage.removeItem(key)
                expect(w.localStorage.getItem(key)).to.be.null
                cy.task('echo',value)
            }).its('ready').should('eq',true)
        })
        it('recursive and breadth first component reads return live references',()=>{
            cy.visit('/')
            component().then(vm=>{expect(vm.systemTime).to.eq('clock');vm.timer=2;vm.handleSizeChange(10);expect(vm.timer).to.eq(10)})
            cy.window().then(w=>{
                const walk=(vm)=>{if(typeof vm.handleSizeChange==='function')return vm;return vm.$children.map(walk).find(x=>x)}
                const vm=walk(w.document.querySelector('main').__vue__)
                expect(vm.loginForm.name).to.eq('Alice')
                cy.task('echo',vm.timer)
            }).should('eq',10)
        })
        it('native input event and click execute in source order',()=>{
            cy.visit('/')
            cy.window().then(w=>{
                const node=w.document.querySelector('input')
                node.value='changed'
                node.dispatchEvent(new Event('input',{bubbles:true}))
                const b=w.document.querySelector('button')
                b.click()
                expect(w.document.querySelector('output').textContent).to.eq('changed!')
                cy.setCookie('dynamic',w.location.pathname)
            })
            cy.getCookie('dynamic').should('have.property','value','/')
        })
        it('static loop and runtime local collection snapshots',()=>{
            cy.visit('/')
            const seen=[]
            for(const label of ['A','B']){cy.then(()=>{seen.push(label);cy.task('echo',label)})}
            cy.then(()=>{expect(seen).to.deep.equal(['A','B']);cy.task('echo',seen)})
            cy.task('echo',JSON.stringify(seen)).should('eq','[]')
        })
        it('failed assertion stops later native actions and queued commands',()=>{
            cy.visit('/')
            cy.window().then(w=>{expect(false).to.eq(true);w.document.querySelector('missing').click();cy.setCookie('never','set');cy.task('never','called')})
        })
        it('wrong expected type stops native action',()=>{
            cy.visit('/')
            cy.window().then(w=>{const n=w.document.querySelectorAll('button').length;expect(n).to.be.gt('0');w.document.querySelector('missing').click();cy.task('never',null)})
        })
        it('runtime storage rejects objects',()=>{cy.visit('/');cy.window().then(w=>{w.localStorage.setItem('bad',{});cy.task('never',null)})})
        it('bounded data driven while fails explicitly',()=>{cy.visit('/');cy.window().then(w=>{let n=0;while(n<1001){n++};cy.task('never',null)})})
        it('recursive helper has a depth bound',()=>{cy.visit('/');cy.window().then(w=>{const fn=()=>fn();fn();cy.task('never',null)})})
        it('native actions have a per callback bound',()=>{cy.visit('/');cy.window().then(w=>{let n=0;while(n<65){w.document.querySelector('button').click();n++};cy.task('never',null)})})
        it('missing native targets fail without fabricating success',()=>{cy.visit('/');cy.get('main').then(c=>{const p=c.find('button');if(c.length>=1)p[0].click()})})
    "#,4,&["实际为 false","期望 be.greaterThan","存储键和值需要文本","while 超过 1000 次","调用深度超过 64","副作用超过 64 次","方法与读取类型不匹配：click"],Some(&Tasks));
}

#[test]
fn v6_stateful_routes_keep_request_order_and_reset_between_cases() {
    struct Echo;
    impl super::TaskRunner for Echo {
        fn execute(&self,_:&str,value:Option<serde_json::Value>,_:Option<u64>,_:&mut dyn FnMut()->Result<(),String>)->Result<serde_json::Value,String>{Ok(value.unwrap_or_default())}
    }
    run_fixture(r#"<!doctype html><button>request</button><output>idle</output><script>
        let step=0;document.querySelector('button').onclick=()=>fetch('/items.json?type='+ (++step)).then(r=>r.json()).then(v=>document.querySelector('output').textContent=JSON.stringify(v));
    </script>"#,r#"
        function setup(){
            let stage=1
            const seen={}
            const types=new Set()
            cy.intercept('GET','/items.json*',req=>{
                const type=String(req.query.type)
                types.add(type)
                seen[type]={stage:stage}
                if(type==='1'){stage+=1;req.reply({body:{stage:stage}});return}
                stage+=2
                req.reply({body:{stage:stage}})
            }).as('items')
            return cy.then(()=>{expect(stage).to.eq(1)})
        }
        it('state updates affect later replies and assertions',()=>{
            let stage=1
            let touched=false
            const seen={}
            const types=new Set()
            cy.intercept('GET','/items.json*',req=>{
                const type=String(req.query.type)
                types.add(type);touched=true;seen[type]={stage:stage}
                if(type==='1'){stage+=1;req.reply({body:{stage:stage}});return}
                stage+=2;req.reply({body:{stage:stage}})
            }).as('items')
            cy.visit('/')
            cy.get('button').click();cy.wait('@items').its('response.body.stage').should('eq',2)
            cy.get('button').click();cy.wait('@items').its('response.body.stage').should('eq',4)
            cy.then(()=>{expect(stage).to.eq(4);expect(touched).to.eq(true);expect(seen).to.deep.equal({'1':{stage:1},'2':{stage:2}});expect([...types].sort()).to.deep.equal(['1','2']);cy.task('echo',stage)})
        })
        it('a new test and helper expansion start with independent state',()=>{
            setup();cy.visit('/');cy.get('button').click();cy.wait('@items').its('response.body.stage').should('eq',2)
        })
    "#,2,&[],Some(&Echo));
}

#[test]
fn v6_explicit_exception_capture_is_typed_and_case_local() {
    struct Echo;
    impl super::TaskRunner for Echo {
        fn execute(&self,_:&str,value:Option<serde_json::Value>,_:Option<u64>,_:&mut dyn FnMut()->Result<(),String>)->Result<serde_json::Value,String>{Ok(value.unwrap_or_default())}
    }
    let details=run_fixture(r#"<!doctype html><main>before</main><script>
        if(localStorage.getItem('broken'))JSON.parse(localStorage.getItem('broken'));
        document.querySelector('main').textContent='ready';
    </script>"#,r#"
        it('explicit capture retains name and message for the original assertion',()=>{
            let thrown=null
            cy.visit('/');cy.setLocalStorage('broken','{private-marker')
            cy.on('uncaught:exception',err=>{thrown=err;return false})
            cy.visit('/')
            cy.then(()=>{expect(thrown.name).to.eq('SyntaxError');expect(thrown.message.length).to.be.gt(0);cy.task('echo',thrown.name)})
            cy.get('main').should('have.text','before')
        })
        it('the next case starts with a null capture',()=>{
            let thrown=null
            cy.clearLocalStorage()
            cy.on('uncaught:exception',err=>{thrown=err;return false})
            cy.visit('/')
            cy.then(()=>{expect(thrown).to.be.null;cy.task('echo',thrown)})
        })
        it('the next case restores the default error policy',()=>{
            cy.setLocalStorage('broken','{private-marker')
            cy.visit('/')
            cy.task('never','must not run')
        })
    "#,2,&["页面未捕获异常：SyntaxError"],Some(&Echo));
    assert!(details.iter().any(|d|d.contains("忽略页面异常：SyntaxError")));
    assert!(details.iter().all(|d|!d.contains("private-marker")));
}

#[test]
fn v7_disk_length_ranges_retry_and_keep_element_subject_in_browsers() {
    struct Echo;
    impl super::TaskRunner for Echo {
        fn execute(&self,_:&str,value:Option<serde_json::Value>,_:Option<u64>,_:&mut dyn FnMut()->Result<(),String>)->Result<serde_json::Value,String>{Ok(value.unwrap_or_default())}
    }
    run_fixture(r#"<!doctype html><ul><li>one</li><li>two</li></ul><script>setTimeout(()=>document.querySelector('ul').insertAdjacentHTML('beforeend','<li>three</li>'),300)</script>"#,r#"
        it('range assertion retries late elements and retains the collection',()=>{
            cy.visit('/')
            cy.get('li').should('have.length.greaterThan',2).and('have.length.below',4).first().should('have.text','one')
            cy.get('li').should('have.length.above',1).last().should('have.text','three')
            cy.get('missing').should('have.length.lessThan',1).should('have.length',0)
        })
        it('range failure stops later queued tasks',()=>{
            cy.visit('/')
            cy.get('li').should('have.length.greaterThan',10)
            cy.task('never','called')
        })
    "#,1,&["期望 be.greaterThan 10"],Some(&Echo));
}
