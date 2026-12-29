use super::*;
use CallbackField as F;
use CallbackQuery as Q;

impl Cursor<'_> {
    // Keep V4 callbacks that log a selector count alongside a location, storage
    // or route binding in one page turn. More complex DOM plans need observe().
    pub(super) fn mixed_window_counts(
        &self,
        inputs: &mut [TaskInput],
        checks: &mut [(CallbackRead, Call)],
    ) -> Result<(), String> {
        let unsupported = || self.err("文档集合与其他快照需要放在独立的 then 中");
        let count = |queries: &[Q]| match queries {
            [Q::Native(css)] => Ok(SnapshotRead::DocumentCount(css.clone())),
            _ => Err(unsupported()),
        };
        for input in inputs {
            let TaskInput::Dom(parts) = input else { continue; };
            let [DomPart::Literal(prefix), DomPart::Read { queries, field: F::Length, json: false, limit: None }] = parts.as_slice() else {
                return Err(unsupported());
            };
            *input = TaskInput::Snapshot { read: count(queries)?, prefix: prefix.clone(), suffix: String::new(), field: None };
        }
        for (read, check) in checks {
            if let CallbackRead::Dom { queries, field } = read {
                if *field != F::Length || check.expected_dom.is_some() { return Err(unsupported()); }
                *read = CallbackRead::Snapshot(count(queries)?);
            }
        }
        Ok(())
    }

    // Distinguish DOM reads from the existing location, storage and network
    // snapshots before choosing a task argument parser.
    pub(super) fn window_dom_start(&self, reads: &Reads) -> bool {
        let mut p = self.clone();
        if p.eat_ident("JSON") && p.route_tokens(&[".", "stringify", "("]).is_err() {
            return false;
        }
        p.eat('(');
        p.skip_ws();
        if p.rest().starts_with("!!") {
            return true;
        }
        let Some(root) = p.read_ident() else { return false; };
        match reads.get(&root) {
            Some((CallbackRead::Dom { .. }, _)) => true,
            Some((CallbackRead::Path(path), _)) if path.is_empty() => {
                p.route_tokens(&["."]).is_ok() && p.eat_ident("document")
            }
            _ => matches!(root.as_str(), "Array" | "document"),
        }
    }

    pub(super) fn document_path(
        &mut self,
        env: &Env,
        reads: &mut Reads,
        remaining: &mut usize,
    ) -> Result<CallbackRead, String> {
        let mut probe = self.clone();
        let root = probe.read_ident().ok_or_else(|| self.err("需要文档或节点变量"))?;
        match reads.get_mut(&root) {
            Some((CallbackRead::Dom { .. }, _)) => return self.read_path(reads, remaining, true),
            Some((CallbackRead::Path(path), used)) if path.is_empty() => {
                probe.route_tokens(&[".", "document"])?;
                *used = true;
            }
            None if root == "document" && !env.static_values.contains_key(&root)
                && !env.bindings.contains_key(&root) && !env.functions.contains_key(&root)
                && !env.factories.contains_key(&root) && !env.route_vars.contains_key(&root) => (),
            _ => return Err(self.err("只能从被测文档或局部节点读取")),
        }
        let mut first = probe.clone();
        first.route_tokens(&["."])?;
        let mut queries = vec![];
        if first.eat_ident("body") {
            queries.push(Q::Body);
            probe = first;
        } else if !first.clone().eat_ident("querySelector") && !first.eat_ident("querySelectorAll") {
            return Err(first.err("document 仅支持 body、querySelector 和 querySelectorAll"));
        }
        *self = probe;
        self.path_tail(CallbackRead::Dom { queries, field: F::Node }, reads, remaining, true)
    }

    pub(super) fn window_dom_expr(
        &mut self,
        env: &Env,
        reads: &mut Reads,
        remaining: &mut usize,
    ) -> Result<CallbackRead, String> {
        let present = self.rest().starts_with("!!");
        if present { self.route_tokens(&["!!"])?; }
        let read = if self.clone().eat_ident("Array") {
            self.array_from(env, reads, remaining, true)?
        } else {
            self.document_path(env, reads, remaining)?
        };
        self.dom_tail(read, reads, present)
    }

    // A missing parent is false only with this explicit same-node guard.
    // Plain child reads on a missing node must still throw.
    pub(super) fn guarded_child(&mut self, root: Option<String>, read: &mut CallbackRead) -> Result<(), String> {
        let CallbackRead::Dom { queries, field: field @ (F::Node | F::NullableNode) } = read else { return Ok(()); };
        let mut p = self.clone();
        p.skip_ws();
        if !p.eat('?') { return Ok(()); }
        let root = root.ok_or_else(|| self.err("条件需要局部节点"))?;
        p.route_tokens(&["!!", &root, ".", "querySelector", "("])?;
        let css = p.css_literal()?;
        p.route_tokens(&[")", ":"])?;
        if !p.eat_ident("false") { return Err(p.err("节点不存在时仅支持 false")); }
        queries.push(Q::ChildPresent(css));
        *field = F::Boolean;
        *self = p;
        Ok(())
    }
}
