//! A bounded, pure plan over one captured request value. The plan keeps map,
//! filter and property reads in source order; no callback source is evaluated.
use super::*;

fn plan(read: &CallbackRead) -> Option<(usize, String, Vec<RequestOp>)> {
    match read {
        CallbackRead::Snapshot(SnapshotRead::RequestPlan { slot, name, ops }) => {
            Some((*slot, name.clone(), ops.clone()))
        }
        CallbackRead::Snapshot(SnapshotRead::Request {
            slot,
            name,
            path,
            guarded,
            cast,
            map,
        }) => {
            let mut ops = vec![];
            if *map {
                ops.push(RequestOp::Map(vec![RequestColumn { empty_fallback: false,
                    key: None,
                    path: path.clone(),
                    guarded: *guarded,
                    cast: *cast,
                }]));
            } else if !path.is_empty() || *cast || *guarded {
                ops.push(RequestOp::Read {
                    path: path.clone(),
                    guarded: *guarded,
                    cast: *cast,
                });
            }
            Some((*slot, name.clone(), ops))
        }
        _ => None,
    }
}

impl Cursor<'_> {
    pub(super) fn request_push(
        &self,
        read: &mut CallbackRead,
        op: RequestOp,
    ) -> Result<(), String> {
        let (slot, name, mut ops) = plan(read).ok_or_else(|| self.err("需要同一请求采集变量"))?;
        if ops.len() >= 64 {
            return Err(self.err("请求数组读取超过 64 步"));
        }
        ops.push(op);
        *read = CallbackRead::Snapshot(SnapshotRead::RequestPlan { slot, name, ops });
        Ok(())
    }

    pub(super) fn request_last(
        &mut self,
        read: &mut CallbackRead,
        reads: &mut Reads,
        remaining: &mut usize,
    ) -> Result<bool, String> {
        if plan(read).is_none() || self.peek().is_some_and(|c| c.is_ascii_digit()) {
            return Ok(false);
        }
        let same = self.read_path(reads, remaining, true)?;
        let mut length = read.clone();
        self.request_push(
            &mut length,
            RequestOp::Read {
                path: "length".into(),
                guarded: false,
                cast: false,
            },
        )?;
        if plan(&same) != plan(&length) {
            return Err(self.err("末项下标必须使用同一数组的 length - 1"));
        }
        self.route_tokens(&["-", "1"])?;
        self.expect(']')?;
        self.request_push(read, RequestOp::Last)?;
        Ok(true)
    }

    fn projection(&mut self, param: &str) -> Result<RequestColumn, String> {
        self.skip_ws();
        let cast = self.eat_ident("String");
        if cast {
            if param == "String" {
                return Err(self.err("映射参数不能遮蔽 String"));
            }
            self.route_tokens(&["("])?;
        }
        if !self.eat_ident(param) {
            return Err(self.err("数组回调只能读取自身参数"));
        }
        self.skip_ws();
        let guarded = self.rest().starts_with("&&");
        if guarded {
            self.route_tokens(&["&&", param])?;
        }
        let mut path = String::new();
        loop {
            let mut next = self.clone();
            next.skip_ws();
            if !next.eat('.') {
                break;
            }
            next.skip_ws();
            let field = next
                .read_ident()
                .filter(|s| {
                    !invalid_name(s)
                        && !matches!(s.as_str(), "__proto__" | "constructor" | "prototype")
                })
                .ok_or_else(|| next.err("需要静态请求字段"))?;
            if !path.is_empty() {
                path.push('.');
            }
            path.push_str(&field);
            *self = next;
        }
        if guarded && path.is_empty() {
            return Err(self.err("短路表达式需要参数字段"));
        }
        if cast {
            self.route_tokens(&[")"])?;
        }
        Ok(RequestColumn { empty_fallback: false,
            key: None,
            path,
            guarded,
            cast,
        })
    }

    pub(super) fn request_method(
        &mut self,
        read: &mut CallbackRead,
        name: &str,
    ) -> Result<bool, String> {
        if plan(read).is_none() {
            return Ok(false);
        }
        if !matches!(name, "map" | "filter") {
            return Ok(false);
        }
        let param = self.arrow_parameter()?;
        if name == "filter" {
            let column = self.projection(&param)?;
            if column.guarded || column.cast {
                return Err(self.err("filter 仅支持参数或其静态字段"));
            }
            self.skip_ws();
            let nullish = self.rest().starts_with("!=") && !self.rest().starts_with("!==");
            let negative = nullish || self.rest().starts_with("!==");
            self.route_tokens(&[if nullish {
                "!="
            } else if negative {
                "!=="
            } else {
                "==="
            }])?;
            let expected = if nullish {
                if !self.eat_ident("null") {
                    return Err(self.err("宽松比较仅支持 != null"));
                }
                Value::Null
            } else if self.at_string() {
                Value::String(self.parse_quoted_static()?)
            } else if self.eat_ident("null") {
                Value::Null
            } else if self.eat_ident("true") {
                Value::Bool(true)
            } else if self.eat_ident("false") {
                Value::Bool(false)
            } else {
                let n = self
                    .parse_number()?
                    .parse::<i64>()
                    .ok()
                    .filter(|n| n.unsigned_abs() <= 9_007_199_254_740_991)
                    .ok_or_else(|| self.err("filter 需要安全整数或静态标量"))?;
                Value::from(n)
            };
            self.request_push(
                read,
                RequestOp::Filter {
                    path: column.path,
                    expected,
                    negative,
                    nullish,
                },
            )?;
        } else {
            let mut columns = vec![];
            let object = self.eat('(');
            if object {
                self.route_tokens(&["{"])?;
                loop {
                    if columns.len() >= 32 {
                        return Err(self.err("每项映射最多 32 个字段"));
                    }
                    let key = self
                        .read_ident()
                        .filter(|s| !invalid_name(s) && s != "__proto__")
                        .ok_or_else(|| self.err("映射对象需要静态字段名"))?;
                    if columns
                        .iter()
                        .any(|c: &RequestColumn| c.key.as_ref() == Some(&key))
                    {
                        return Err(self.err("映射对象字段不能重复"));
                    }
                    self.route_tokens(&[":"])?;
                    let mut column = self.projection(&param)?;
                    column.key = Some(key);
                    columns.push(column);
                    self.skip_ws();
                    if self.eat('}') {
                        break;
                    }
                    self.route_tokens(&[","])?;
                }
                self.route_tokens(&[")"])?;
            } else {
                columns.push(self.projection(&param)?);
            }
            self.request_push(read, RequestOp::Map(columns))?;
        }
        Ok(true)
    }

    pub(super) fn history_read(
        &mut self,
        env: &Env,
        reads: &mut Reads,
        remaining: &mut usize,
    ) -> Result<CallbackRead, String> {
        let shadow = reads.contains_key("String")
            || env.static_values.contains_key("String")
            || env.bindings.contains_key("String")
            || env.functions.contains_key("String")
            || env.factories.contains_key("String");
        if self.clone().eat_ident("String") {
            if shadow {
                return Err(self.err("String 不能被遮蔽"));
            }
            self.route_tokens(&["String", "("])?;
            let mut read = self.read_path(reads, remaining, true)?;
            self.skip_ws();
            if self.rest().starts_with("&&") {
                self.route_tokens(&["&&"])?;
                let mut right = self.read_path(reads, remaining, true)?;
                let (slot, _, left) = plan(&read).ok_or_else(|| self.err("String 需要请求字段"))?;
                let (other, _, ops) =
                    plan(&right).ok_or_else(|| self.err("短路表达式需要同一请求字段"))?;
                let [RequestOp::Read {
                    path, cast: false, ..
                }] = ops.as_slice()
                else {
                    return Err(self.err("短路表达式只能读取请求根字段"));
                };
                if !left.is_empty() || slot != other {
                    return Err(self.err("短路表达式需要同一请求根"));
                }
                right = CallbackRead::Snapshot(SnapshotRead::RequestPlan {
                    slot,
                    name: plan(&right).unwrap().1,
                    ops: vec![RequestOp::Read {
                        path: path.clone(),
                        guarded: true,
                        cast: true,
                    }],
                });
                read = right;
            } else {
                self.request_push(
                    &mut read,
                    RequestOp::Read {
                        path: String::new(),
                        guarded: false,
                        cast: true,
                    },
                )?;
            }
            self.skip_ws();
            self.expect(')')?;
            return Ok(read);
        }
        let mut read = self.read_path(reads, remaining, true)?;
        let end = self.i;
        self.skip_ws();
        // Retain the legacy same-root short circuit, including its null result.
        if self.rest().starts_with("&&") {
            if let CallbackRead::Snapshot(SnapshotRead::Request { path, slot, .. }) = &read {
                if path.is_empty() {
                    self.route_tokens(&["&&"])?;
                    let mut right = self.read_path(reads, remaining, true)?;
                    if let CallbackRead::Snapshot(SnapshotRead::Request {
                        slot: other,
                        guarded,
                        ..
                    }) = &mut right
                    {
                        if slot == other {
                            *guarded = true;
                            read = right;
                        } else {
                            return Err(self.err("短路表达式需要同一请求根"));
                        }
                    } else {
                        return Err(self.err("短路表达式需要请求字段"));
                    }
                }
            }
        } else {
            self.i = end;
        }
        if shadow
            && plan(&read).is_some_and(|(_, _, ops)| {
                ops.iter().any(|op| {
                    matches!(op,
            RequestOp::Map(columns) if columns.iter().any(|c| c.cast))
                })
            })
        {
            return Err(self.err("String 不能被遮蔽"));
        }
        Ok(read)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_plans_reject_side_effects_foreign_indices_and_incomplete_callbacks() {
        let source = |body: &str| {
            format!("it('case',()=>{{const seen=[];cy.intercept('POST','/entries',r=>{{seen.push(r.body);r.reply({{body:1}})}});cy.then(()=>{{{body}}})}})")
        };
        for body in [
            "expect(seen.filter(r=>r.id===1 || true).length).to.eq(1)",
            "const rows=seen.filter(r=>r.id===1);const last=rows[seen.length - 1];expect(last.id).to.eq(1)",
            "const last=seen[seen.length - 2];expect(last.id).to.eq(1)",
            "const rows=seen.filter(r=>r.kind==='A').map(r=>({id:r.id,kind:String(r.kind)}));const last=rows[rows.length - 1];expect(last.id).to.eq(3)",
            "const types=seen.map(r=>String(r && r.type));expect(types).to.have.members(['1','1'])",
            "expect(seen.filter(r=>r.value != null).length).to.eq(1)",
            "cy.task('log','rows='+JSON.stringify(seen.filter(r=>r.id===1)))",
        ] {
            let script=source(body);
            parse_with_tasks(&script).unwrap();
            assert!(parse_run(&script).is_err());
            assert!(parse_proposal(&script).is_err());
        }
        for body in [
            "expect(seen.filter(r=>mutate(r)).length).to.eq(1)",
            "expect(seen.filter(r=>r.id===9007199254740992).length).to.eq(1)",
            "const rows=seen.map(r=>({id:r.id,id:r.kind}));expect(rows.length).to.eq(1)",
            "const rows=seen.map(r=>({id:outside.id}));expect(rows.length).to.eq(1)",
            "const rows=seen.map(r=>r.remove());expect(rows.length).to.eq(1)",
            "expect(seen.map(r=>({id:r.id}))).to.have.members([{id:1}])",
            "expect(seen.map(r=>r.id)).to.deep.equal([1]);unknown()",
            "const String=seen[0].kind;const names=seen.map(r=>String(r.kind));expect(names.length).to.eq(1)",
        ] { assert!(parse_with_tasks(&source(body)).is_err(), "{body}"); }
        let too_many = format!(
            "expect(seen{}.length).to.eq(0)",
            ".filter(r=>r.id===1)".repeat(65)
        );
        assert!(parse_with_tasks(&source(&too_many)).is_err());
    }
}
