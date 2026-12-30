//! Bounded disk-script chainer references. A reference advances with every use,
//! just as Cypress's $Chainer does; it is not a snapshot of its initializer.
use super::*;

#[derive(Clone)]
pub(super) struct Variable {
    prefix: Vec<Call>,
    active: bool,
}

fn validate(calls: &[Call]) -> Result<(), &'static str> {
    for call in calls {
        if !matches!(
            call.method.as_str(),
            "get"
                | "contains"
                | "find"
                | "first"
                | "last"
                | "eq"
                | "filter"
                | "children"
                | "closest"
                | "should"
                | "and"
                | "invoke"
                | "its"
                | "as"
                | "click"
                | "type"
                | "clear"
                | "check"
                | "uncheck"
                | "select"
                | "trigger"
        ) || !call.checks.is_empty()
            || call.task_input.is_some()
        {
            return Err("命令链变量目前仅支持元素查询、静态动作与字符串断言，不支持回调或其他命令");
        }
    }
    Ok(())
}

impl Cursor<'_> {
    pub(super) fn starts_command_variable(&self) -> bool {
        let mut probe = self.clone();
        probe.skip_ws();
        if probe.read_ident().is_none() {
            return false;
        }
        probe.skip_ws();
        if !probe.eat('=') {
            return false;
        }
        probe.skip_ws();
        if probe.read_ident().as_deref() != Some("cy") {
            return false;
        }
        probe.skip_ws();
        probe.peek() == Some('.')
    }

    pub(super) fn command_variable(&mut self, env: &mut Env) -> Result<Vec<Call>, String> {
        self.skip_ws();
        let site = self.clone();
        let name = self
            .read_ident()
            .ok_or_else(|| self.err("命令链变量需要名称"))?;
        if callback::invalid_name(&name)
            || name == "cy"
            || env.command_variables.contains_key(&name)
            || env.static_values.contains_key(&name)
            || env.bindings.contains_key(&name)
            || env.functions.contains_key(&name)
            || env.factories.contains_key(&name)
            || env.route_vars.contains_key(&name)
            || env.command_params.contains_key(&name)
            || env.plan_callbacks.contains_key(&name)
        {
            return Err(site.err("命令链变量不能遮蔽已有声明或保留名称"));
        }
        self.skip_ws();
        self.expect('=')?;
        self.skip_ws();
        if self.read_ident().as_deref() != Some("cy") {
            return Err(self.err("命令链变量必须从 cy 开始"));
        }
        let mut calls = self.parse_chain(env)?;
        validate(&calls).map_err(|e| site.err(e))?;
        if calls.len() > 4096 {
            return Err(site.err("命令链变量累计超过 4096 条命令"));
        }
        if !calls.first().is_some_and(|c| {
            matches!(c.method.as_str(), "get" | "contains") && !c.args[0].starts_with('@')
        }) {
            return Err(site.err("命令链变量需要从直接元素查询开始"));
        }
        self.skip_ws();
        if self.peek() == Some(',') {
            return Err(self.err("命令链变量必须独立声明"));
        }
        seal(env);
        let variable = Variable {
            prefix: calls.clone(),
            active: true,
        };
        for call in &mut calls {
            call.line.get_or_insert(site.line());
        }
        env.command_variables.insert(name, variable);
        Ok(calls)
    }

    pub(super) fn continue_command_variable(
        &mut self,
        name: &str,
        env: &mut Env,
    ) -> Result<Vec<Call>, String> {
        let site = self.clone();
        let variable = env.command_variables[name].clone();
        if !variable.active {
            return Err(site.err("命令链变量仅支持连续调用；插入其他命令链或运行时状态声明后不能再次引用，请使用官方 Cypress 执行原稿"));
        }
        let prefix_len = variable.prefix.len();
        let mut prefix = self.parse_chain_from(env, variable.prefix)?;
        let mut tail = prefix.split_off(prefix_len);
        validate(&tail).map_err(|e| site.err(e))?;
        // Keep source sites on all continuations, including preflight failures.
        for call in &mut tail {
            call.line.get_or_insert(site.line());
        }
        prefix.extend(tail.iter().cloned());
        if prefix.len() > 4096 {
            return Err(site.err("命令链变量累计超过 4096 条命令"));
        }
        env.command_variables.get_mut(name).unwrap().prefix = prefix;
        Ok(tail)
    }
}

pub(super) fn seal(env: &mut Env) {
    for variable in env.command_variables.values_mut() {
        variable.active = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chain_variables_advance_subject_and_keep_original_failure_line() {
        let source="it('original pattern',()=>{\nconst link=cy.get('a');\nlink.should('have.attr','href');\nlink.invoke('attr','href').should('contain','code=');\n})";
        let error = parse_with_tasks(source).unwrap_err();
        assert!(error.contains("第 4 行"), "{error}");
        assert!(error.contains("text"), "{error}");
        let valid="it('text',()=>{const link=cy.get('a');link.should('have.attr','href');link.should('eq','/quote')})";
        let case = parse_with_tasks(valid).unwrap().remove(0);
        assert_eq!(
            case.commands
                .iter()
                .flatten()
                .filter(|c| c.method == "get")
                .count(),
            1
        );
        assert_eq!(case.commands.len(), 1);
        for parser in [parse_run, parse_proposal] {
            assert!(parser(valid).is_err());
        }
    }

    #[test]
    fn chain_variables_reject_unsupported_scope_and_syntax() {
        for source in [
            "const x=cy.get('a');it('x',()=>{x.should('exist')})",
            "it('x',()=>{let x=cy.get('a');x.should('exist')})",
            "it('x',()=>{var x=cy.get('a');x.should('exist')})",
            "it('x',()=>{const x=cy.get('a'),y=cy.get('b');x.should('exist')})",
            "it('x',()=>{const x=cy.get('a');const y=x;y.should('exist')})",
            "it('x',()=>{const x=cy.get('a');x=cy.get('b')})",
            "it('x',()=>{const x=cy.get('a');const x='new'})",
            "it('x',()=>{const x=cy.get('a');let x; x.should('exist')})",
            "it('x',()=>{const x='old';const x=cy.get('a')})",
            "it('x',()=>{const x=cy.get('a');let x=0;cy.wait(0)})",
            "it('x',()=>{const x=cy.get('a');let other=0,x=0;cy.wait(0)})",
            "it('x',()=>{const x=cy.get('a');function x(){cy.wait(0)}})",
            "it('x',()=>{const x=cy.get('a');const y=cy.get('b');x.should('exist')})",
            "it('x',()=>{const x=cy.get('a');cy.get('b');x.should('exist')})",
            "it('x',()=>{const x=cy.get('a');let n=0;x.should('exist');cy.intercept('GET','/x',r=>{n++;r.reply({body:1})})})",
            "function read(){cy.get('b')}it('x',()=>{const x=cy.get('a');read();x.should('exist')})",
            "function read(){cy.get('b')}it('x',()=>{const x=cy.get('a');const y=read();x.should('exist')})",
            "it('x',()=>{const x=cy.get('a');for(const i of [1]){cy.get('b')}x.should('exist')})",
            "it('x',()=>{const x=cy.get('a');x.then(a=>{expect(a.length).to.eq(1)})})",
            "it('x',()=>{const x=cy.task('read');x.should('eq',1)})",
            "it('x',()=>{const x=cy.get('a');x.should('have.attr','href');x.click()})",
            "it('x',()=>{const x=cy.get('a')});it('y',()=>{x.should('exist')})",
            "beforeEach(()=>{const x=cy.get('a')});it('y',()=>{x.should('exist')})",
            "function read(){x.should('exist')}it('x',()=>{const x=cy.get('a');read()})",
            "it('x',()=>{const x=cy.get('a');for(const i of [1]){x.should('exist')}})",
            "it('x',()=>{const x=cy.get('a');for(const x of [1]){cy.wait(0)}})",
            "it('x',()=>{cy.saveChainSubject('chain-0')})",
            "it('x',()=>{cy.loadChainSubject('chain-0')})",
        ] {
            assert!(parse_with_tasks(source).is_err(), "{source}");
        }
    }

    #[test]
    fn chain_variables_helpers_and_loops_keep_initializers_in_order() {
        let source = r#"
            function read(){const link=cy.get('a');link.should('have.attr','href');link.should('eq','/quote')}
            it('slots',()=>{read();read();for(const id of ['a','b']){const link=cy.get(id);link.should('exist')}})
        "#;
        let tests = parse_with_tasks(source).unwrap();
        let queries: Vec<_> = tests[0]
            .commands
            .iter()
            .flatten()
            .filter(|c| c.method == "get")
            .map(|c| c.args[0].as_str())
            .collect();
        assert_eq!(queries, ["a", "a", "a", "b"]);
    }
}
