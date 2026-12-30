//! Lower a complete then block to one synchronous observation followed by
//! independent command boundaries. No task is dispatched by the observation.
use super::*;

impl Cursor<'_> {
    pub(in crate::spec) fn then_queue(
        &mut self,
        kind: &str,
        env: &Env,
    ) -> Result<Vec<Call>, String> {
        let local = Env { queue_initials: false, ..env.clone() };
        let env = &local;
        if kind == "cookieTask" { return self.v5_then(kind,env); }
        if kind == "countTask" || (kind == "windowTask" && self.empty_arrow()) {
            let mut read = self.clone();
            if let Ok(call) = read.assertion_callback("routeCheck", env) {
                *self = read;
                return Ok(vec![call]);
            }
        }
        let mut commands = vec![];
        let mut normal = self.clone();
        let observation = match normal.callback_body(kind, env, &mut commands) {
            Ok(call)
                if matches!(kind, "countTask" | "windowTask")
                    && call.task_input.is_none()
                    && !call.checks.is_empty() =>
            {
                let mut plan = self.clone();
                let calls = plan.v5_then(kind, env)?;
                *self = plan;
                return Ok(calls);
            }
            Ok(call) => {
                *self = normal;
                call
            }
            Err(original) => {
                let mut plan = self.clone();
                return match plan.v5_then(kind, env) {
                    Ok(calls) => {
                        *self = plan;
                        Ok(calls)
                    }
                    Err(error) => { if std::env::var_os("TTT_PLAN_TRACE").is_some(){eprintln!("plan error: {error}")}; Err(original) },
                };
            }
        };
        if observation.task_input.is_some() || !observation.checks.is_empty() {
            commands.insert(0, observation);
        }
        Ok(commands)
    }

    pub(super) fn enqueue_command(
        &mut self,
        kind: &str,
        env: &Env,
        reads: &mut Reads,
        remaining: &mut usize,
        commands: &mut Vec<Call>,
        inputs: &mut Vec<TaskInput>,
    ) -> Result<(), String> {
        if env.nested >= 6 || commands.len() >= 64 {
            return Err(self.err("then 命令队列超过 6 层或 64 条"));
        }
        let mut probe = self.clone();
        probe.route_tokens(&["."])?;
        let mut local = env.clone();
        local.nested += 1;
        // Never resolve a runtime local as an outer static argument.
        for name in reads.keys() {
            local.static_values.remove(name);
            local.bindings.remove(name);
            local.factories.remove(name);
            local.functions.remove(name);
        }
        let mut dynamic = false;
        if probe.eat_ident("task") {
            probe.skip_ws();
            probe.task_name()?;
            if probe.eat(',') {
                probe.skip_ws();
                if probe.at_string() {
                    probe.parse_quoted_static()?;
                    probe.skip_ws();
                    dynamic = probe.peek() == Some('+');
                } else if matches!(kind, "dataTask" | "pageTask") {
                    dynamic = probe.read_ident().is_some_and(|id| reads.contains_key(&id));
                }
            }
        }
        let mut chain = if dynamic {
            let (mut task, input) = self.queued_task(kind, &local, reads, remaining)?;
            inputs.push(input);
            task.task_input = Some(Box::new(TaskInput::Prepared));
            let mut tail = self.clone();
            tail.skip_ws();
            if tail.peek() == Some('.') {
                self.parse_chain_from(&local, vec![task])?
            } else {
                vec![task]
            }
        } else {
            self.parse_chain(&local)?
        };
        if chain.len() + commands.len() > 64 {
            return Err(self.err("then 命令队列超过 64 条"));
        }
        chain
            .first_mut()
            .ok_or_else(|| self.err("嵌套命令不能为空"))?
            .chain_start = true;
        commands.extend(chain);
        Ok(())
    }

    pub(super) fn check_sources(
        &self,
        inputs: &[TaskInput],
        checks: &[(CallbackRead, Call)],
    ) -> Result<(), String> {
        for (read, _) in checks {
            if !inputs.iter().any(|input| input.covers(read)) {
                return Err(self.err("回调只能检查同一拦截变量或同一次页面快照"));
            }
        }
        Ok(())
    }
}

impl TaskInput {
    pub(crate) fn covers(&self, read: &CallbackRead) -> bool {
        match self {
            Self::Dom(_) => matches!(read, CallbackRead::Dom { .. }),
            Self::Data { .. } => matches!(read, CallbackRead::Path(_)),
            Self::Page { .. } => matches!(read, CallbackRead::Path(p) if p.is_empty()),
            Self::Locations { first, second, .. } => {
                matches!(read, CallbackRead::Path(p) if location(p).is_some_and(|v|v==*first || v==*second))
            }
            Self::Location { field, .. } => {
                matches!(read, CallbackRead::Path(p) if location(p).as_ref()==Some(field))
            }
            Self::Route { name, field, .. } => {
                matches!(read, CallbackRead::Counter(p) if p == name)
                    || matches!(read, CallbackRead::Path(p) if field.as_ref().is_some_and(|key| *p == format!("location.{key}")))
            }
            Self::Snapshot {
                read: source,
                field,
                ..
            } => {
                matches!(read, CallbackRead::Snapshot(r) if source.same_source(r))
                    || matches!(read, CallbackRead::Path(p) if field.as_ref().is_some_and(|key| *p == format!("location.{key}")))
            }
            _ => false,
        }
    }
}

impl Cursor<'_> {
    // Keep every pure history operation attached to the original capture slot,
    // including when another task logs the unprojected value.
    pub(super) fn request_projection(
        &mut self,
        env: &Env,
        reads: &mut Reads,
        remaining: &mut usize,
    ) -> Result<CallbackRead, String> {
        self.history_read(env, reads, remaining)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_work_must_be_complete_and_explicitly_enabled() {
        let source =
            |body: &str| format!("it('case',()=>{{cy.get('article').then(c=>{{{body}}})}})");
        // V6 checks missing targets at runtime, without replaying actions.
        for valid in [
            "const p=c.find('li'); if(p.length>=1)p[1].click()",
            "const p=c.find('li'); const q=c.find('button'); if(p.length>=1) q[0].click()",
            "const p=c.find('li'); if (p.length>=2) p[1].click()",
            "const b=c[0].querySelector('button'); if(b)b.click()",
            "cy.task('a','n='+c.length); cy.get('article').first().click(); return cy.task('b','n='+c.length)",
        ] {
            let script=source(valid);
            parse_with_tasks(&script).unwrap();
            assert!(parse_run(&script).is_err());
            assert!(parse_proposal(&script).is_err());
        }
        for invalid in [
            "const b=c[0].querySelector('button'); if(b) b.click(); else b.click()",

            "const b=c[0].querySelector('button'); if(b) b.click(); unknown()",
            "const b=c[0].querySelector('button'); if(b) {b.click(); other()}",
            "cy.task('a','n='+c.length); cy.task('b',foo())",
            "cy.task('a','n='+c.length); return 1",
            "cy.task('a','n='+c.length); return\ncy.task('b',false)",
            "cy.task('a','n='+c.length); cy.get('button').then(x=>{x.remove()})",
            "cy.task('a','n='+c.length); cy.get('button').should(x=>{cy.task('bad','n='+x.length)})",
            "cy.task('a','n='+c.attr('id','new'))",
        ] {assert!(parse_with_tasks(&source(invalid)).is_err(),"{invalid}");}
        let many = "cy.task('echo','n='+c.length);".repeat(65);
        assert!(parse_with_tasks(&source(&many)).is_err());
    }
}
