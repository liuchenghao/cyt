//! Lower a complete then block to one synchronous observation followed by
//! independent command boundaries. No task is dispatched by the observation.
use super::*;

impl Cursor<'_> {
    pub(in crate::spec) fn then_queue(
        &mut self,
        kind: &str,
        env: &Env,
    ) -> Result<Vec<Call>, String> {
        let mut commands = vec![];
        let observation = self.callback_body(kind, env, &mut commands)?;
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
    // Scalars and the common history.map(q => String(q && q.field)) form.
    // The projection stays attached to its source slot, including when the
    // original array is also logged by another command.
    pub(super) fn request_projection(
        &mut self,
        env: &Env,
        reads: &mut Reads,
        remaining: &mut usize,
    ) -> Result<CallbackRead, String> {
        let mut probe = self.clone();
        let shadow = reads.contains_key("String")
            || env.static_values.contains_key("String")
            || env.bindings.contains_key("String")
            || env.functions.contains_key("String")
            || env.factories.contains_key("String");
        if !shadow && probe.eat_ident("String") {
            probe.route_tokens(&["("])?;
            let mut read = probe.callback_expr(reads, remaining)?;
            let CallbackRead::Snapshot(SnapshotRead::Request {
                cast, map: false, ..
            }) = &mut read
            else {
                return Err(self.err("String 需要请求字段"));
            };
            *cast = true;
            probe.skip_ws();
            probe.expect(')')?;
            *self = probe;
            return Ok(read);
        }
        if !shadow {
            if let Some(name) = probe.read_ident() {
                if let Some((
                    CallbackRead::Snapshot(SnapshotRead::Request {
                        slot,
                        name: source,
                        path,
                        cast: false,
                        ..
                    }),
                    used,
                )) = reads.get_mut(&name)
                {
                    probe.skip_ws();
                    if path.is_empty() && probe.eat('.') {
                        probe.skip_ws();
                        if probe.eat_ident("map") {
                            probe.route_tokens(&["("])?;
                            let param = probe.arrow_parameter()?;
                            if param == "String" {
                                return Err(self.err("map 参数不能遮蔽 String"));
                            }
                            probe.route_tokens(&["String", "(", &param, "&&", &param, "."])?;
                            let key = probe
                                .read_ident()
                                .ok_or_else(|| probe.err("需要静态字段"))?;
                            probe.route_tokens(&[")"])?;
                            probe.expect(')')?;
                            *used = true;
                            *self = probe;
                            return Ok(CallbackRead::Snapshot(SnapshotRead::Request {
                                slot: *slot,
                                name: source.clone(),
                                path: key,
                                guarded: true,
                                cast: true,
                                map: true,
                            }));
                        }
                    }
                }
            }
        }
        self.callback_expr(reads, remaining)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_work_must_be_complete_and_explicitly_enabled() {
        let source =
            |body: &str| format!("it('case',()=>{{cy.get('article').then(c=>{{{body}}})}})");
        for valid in [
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
            "const b=c[0].querySelector('button'); if(b) b.click(); unknown()",
            "const p=c.find('li'); if(p.length>=1)p[1].click()",
            "const p=c.find('li'); const q=c.find('button'); if(p.length>=1) q[0].click()",
            "const b=c[0].querySelector('button'); if(b) {b.click(); other()}",
            "const b=c[0].querySelector('button'); if(b) b.click(); else b.click()",
            "cy.task('a','n='+c.length); cy.task('b',foo())",
            "cy.task('a','n='+c.length); return 1",
            "cy.task('a','n='+c.length); return\ncy.task('b',false)",
            "cy.task('a','n='+c.length); cy.get('button').then(x=>{x.remove()})",
            "cy.task('a','n='+c.length); cy.get('button').should(x=>{cy.task('bad','n='+x.length)})",
            "cy.task('a','n='+c.attr('id','new'))",
            "cy.task('a','n='+c.length>0&&c.css('display')!=='none')",
        ] {assert!(parse_with_tasks(&source(invalid)).is_err(),"{invalid}");}
        let many = "cy.task('echo','n='+c.length);".repeat(65);
        assert!(parse_with_tasks(&source(&many)).is_err());
    }
}
