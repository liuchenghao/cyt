//! Element operations allowed in disk-spec then blocks only.
use super::*;
use CallbackField as F;
use CallbackQuery as Q;

impl Cursor<'_> {
    pub(super) fn css_literal(&mut self) -> Result<String, String> {
        let s = self.parse_quoted_static()?;
        if s.trim().is_empty() || s.contains(BASE_URL_MARK) {
            return Err(self.err("需要非空静态选择器"));
        }
        Ok(s)
    }

    pub(super) fn collection_method(
        &mut self,
        read: &mut CallbackRead,
        name: &str,
    ) -> Result<bool, String> {
        let CallbackRead::Dom { queries, field } = read else {
            return Ok(false);
        };
        self.skip_ws();
        match (*field, name) {
            (F::NodeArray | F::Strings, _) => return self.array_method(queries, field, name),
            (F::Elements, "eq") => queries.push(Q::Index(
                self.parse_number()?
                    .parse()
                    .map_err(|_| self.err("eq 需要整数"))?,
            )),
            (F::Elements, "last") => queries.push(Q::Index(-1)),
            (F::Elements, "filter") => queries.push(Q::Filter(self.css_literal()?)),
            (F::Elements, "html") => *field = F::Html,
            (F::Elements, "val") => *field = F::Value,
            (F::Elements, "attr") => {
                let key = self.css_literal()?;
                queries.push(Q::Attribute(key));
                *field = F::Attribute;
            }
            (F::Elements, "hasClass") => {
                queries.push(Q::Class(self.css_literal()?));
                *field = F::Boolean;
            }
            (F::Elements, "css") if self.parse_quoted_static()? == "display" => *field = F::Display,
            (F::Node | F::NullableNode, "querySelector" | "querySelectorAll") => {
                queries.push(Q::Native(self.css_literal()?));
                *field = if name == "querySelector" {
                    queries.push(Q::First);
                    F::NullableNode
                } else {
                    F::NodeList
                };
            }
            _ => return Ok(false),
        }
        Ok(true)
    }

    pub(super) fn collection_property(
        &mut self,
        read: &mut CallbackRead,
        key: &str,
    ) -> Result<bool, String> {
        let CallbackRead::Dom { queries, field } = read else {
            return Ok(false);
        };
        match (*field, key) {
            (F::NodeList | F::NodeArray, "length") => *field = F::Length,
            (F::Strings, "length") => {
                queries.push(Q::StringCount);
                *field = F::TextLength;
            }
            (F::Strings, _) if key.parse::<u32>().is_ok() => {
                queries.push(Q::StringAt(key.parse().unwrap()));
                *field = F::Attribute;
            }
            (F::Text, "length") => *field = F::TextLength,
            (F::Elements | F::NodeList | F::NodeArray, _) if key.parse::<i32>().is_ok() => {
                queries.push(Q::Index(key.parse().unwrap()));
                *field = F::Node;
            }
            (F::Node | F::NullableNode, "value") => {
                queries.push(Q::Required);
                *field = F::Value;
            }
            (F::Node | F::NullableNode, "innerHTML") => {
                queries.push(Q::Required);
                *field = F::Html;
            }
            (F::Node | F::NullableNode, "textContent") => {
                queries.push(Q::Required);
                *field = F::Text;
            }
            (F::Rows, _) => {
                let index = key
                    .parse::<u32>()
                    .map_err(|_| self.err("行集合需要固定下标"))?;
                self.route_tokens(&["."])?;
                let key = self.read_ident().ok_or_else(|| self.err("需要行字段"))?;
                if !matches!(queries.last(),Some(Q::Rows(cols)) if cols.iter().any(|c|c.key==key)) {
                    return Err(self.err("未采集此行字段"));
                }
                queries.push(Q::Column(index, key));
                *field = F::Strings;
            }
            _ => return Ok(false),
        }
        Ok(true)
    }

    fn trimmed_node_text(&mut self, name: &str) -> Result<(), String> {
        self.route_tokens(&["(", name, ".", "textContent", "||"])?;
        if !self.parse_quoted_static()?.is_empty() {
            return Err(self.err("节点文本回退必须为空字符串"));
        }
        self.route_tokens(&[")", ".", "trim", "(", ")"])
    }

    pub(super) fn dom_click(
        &mut self,
        reads: &mut Reads,
        checks: &[(CallbackRead, Call)],
    ) -> Result<DomClick, String> {
        self.route_tokens(&["("])?;
        let name = self
            .read_ident()
            .ok_or_else(|| self.err("条件需要局部元素变量"))?;
        let Some((CallbackRead::Dom { queries, field }, used)) = reads.get_mut(&name) else {
            return Err(self.err("条件点击需要元素"));
        };
        *used = true;
        let collection = matches!(field, F::Elements | F::NodeList | F::NodeArray);
        let minimum = if collection {
            self.route_tokens(&[".", "length"])?;
            self.expect('>')?;
            let inclusive = self.eat('=');
            self.skip_ws();
            let n = self
                .parse_number()?
                .parse::<u32>()
                .map_err(|_| self.err("长度需要非负整数"))?;
            n.checked_add(u32::from(!inclusive))
                .ok_or_else(|| self.err("长度溢出"))?
        } else if matches!(field, F::Node | F::NullableNode) {
            1
        } else {
            return Err(self.err("需要原生节点或集合长度判断"));
        };
        // A preceding presence assertion on this exact node is implied by the
        // guard. Other checks would require a second turn or risk a false click.
        for (read, check) in checks {
            if !matches!(read, CallbackRead::Dom{queries:q,field:f} if q==queries && f==field)
                || !matches!(
                    (*field, check.args[0].as_str()),
                    (F::Node, "not.be.undefined") | (F::NullableNode, "not.be.null")
                )
            {
                return Err(self.err("原生点击前只支持对同一节点的存在性断言"));
            }
        }
        self.route_tokens(&[")"])?;
        let block = self.eat('{');
        let mut action = DomClick {
            queries: queries.clone(),
            minimum,
            index: 0,
            times: 0,
        };
        loop {
            self.route_tokens(&[&name])?;
            if collection {
                self.route_tokens(&["["])?;
                let i = self
                    .parse_number()?
                    .parse::<u32>()
                    .map_err(|_| self.err("下标必须为非负整数"))?;
                if i >= minimum || (action.times != 0 && action.index != i) {
                    return Err(self.err("条件未保护点击下标或目标不一致"));
                }
                action.index = i;
                self.route_tokens(&["]"])?;
            }
            self.route_tokens(&[".", "click", "("])?;
            self.expect(')')?;
            action.times += 1;
            self.callback_separator()?;
            if !block {
                break;
            }
            self.skip_ws();
            if self.eat('}') {
                break;
            }
            if action.times >= 8 {
                return Err(self.err("同一节点最多 8 次显式点击"));
            }
        }
        Ok(action)
    }
    fn local_name(&mut self, scope: &mut Vec<String>) -> Result<String, String> {
        self.skip_ws();
        let name = self.read_ident().ok_or_else(|| self.err("需要局部变量"))?;
        if invalid_name(&name) || scope.contains(&name) || name == "__proto__" {
            return Err(self.err("集合变量无效或重复"));
        }
        scope.push(name.clone());
        Ok(name)
    }

    fn empty_array(&mut self) -> Result<(), String> {
        self.route_tokens(&["["])?;
        self.expect(']')?;
        self.callback_separator()
    }

    fn each_node(&mut self, scope: &mut Vec<String>) -> Result<String, String> {
        self.route_tokens(&[".", "each", "(", "("])?;
        self.local_name(scope)?;
        self.route_tokens(&[","])?;
        let node = self.local_name(scope)?;
        self.route_tokens(&[")", "=>"])?;
        Ok(node)
    }

    // Consume the full loop, including the push target and optional class suffix.
    fn collect_text(
        &mut self,
        scope: &mut Vec<String>,
        node: &str,
        target: &str,
    ) -> Result<Option<(String, String, String)>, String> {
        self.skip_ws();
        if !self.eat_ident("const") {
            return Err(self.err("仅支持局部节点文本"));
        }
        let text = self.local_name(scope)?;
        self.route_tokens(&["="])?;
        self.trimmed_node_text(node)?;
        self.eat(';');
        self.route_tokens(&["if", "(", &text, ")", target, ".", "push", "("])
            .map_err(|_| self.err("需要非空文本的 push"))?;
        self.route_tokens(&[&text])?;
        let suffix = if self.eat('+') {
            self.route_tokens(&["(", node, ".", "className", ".", "includes", "("])?;
            let class = self.parse_quoted_static()?;
            self.route_tokens(&[")", "?"])?;
            let yes = self.parse_quoted_static()?;
            self.route_tokens(&[":"])?;
            let no = self.parse_quoted_static()?;
            self.route_tokens(&[")"])?;
            Some((class, yes, no))
        } else {
            None
        };
        self.expect(')')?;
        self.callback_separator()?;
        self.route_tokens(&["}"])?;
        self.expect(')')?;
        self.callback_separator()?;
        Ok(suffix)
    }

    pub(super) fn text_collection(
        &mut self,
        target: &str,
        reads: &mut Reads,
        remaining: &mut usize,
    ) -> Result<CallbackRead, String> {
        self.empty_array()?;
        self.skip_ws();
        let CallbackRead::Dom {
            mut queries,
            field: F::Elements,
        } = self.read_path(reads, remaining, true)?
        else {
            return Err(self.err("each 需要元素集合"));
        };
        let mut scope = vec![target.to_owned()];
        let node = self.each_node(&mut scope)?;
        if self.eat('{') {
            if self.collect_text(&mut scope, &node, target)?.is_some() {
                return Err(self.err("单列文本不支持后缀"));
            }
            queries.push(Q::TextList);
        } else {
            self.route_tokens(&[target, ".", "push", "("])?;
            let text = self.node_text(&node, false)?;
            self.route_tokens(&[")"])?;
            self.expect(')')?;
            self.callback_separator()?;
            queries.push(Q::MapText(text));
        }
        Ok(CallbackRead::Dom {
            queries,
            field: F::Strings,
        })
    }

    pub(super) fn row_collection(
        &mut self,
        param: &str,
        arg: CallbackRead,
        remaining: &mut usize,
    ) -> Result<CallbackRead, String> {
        let CallbackRead::Dom {
            mut queries,
            field: F::Elements,
        } = arg
        else {
            return Err(self.err("each 需要行集合"));
        };
        let mut scope = vec![param.to_owned()];
        self.skip_ws();
        self.expect_str("const")?;
        let target = self.local_name(&mut scope)?;
        self.route_tokens(&["="])?;
        self.empty_array()?;
        self.skip_ws();
        self.expect_str(param)?;
        let row = self.each_node(&mut scope)?;
        self.route_tokens(&["{"])?;
        let mut columns = vec![];
        while self.eat_ident("const") {
            let key = self.local_name(&mut scope)?;
            self.route_tokens(&["="])?;
            self.empty_array()?;
            self.route_tokens(&[&row, ".", "querySelectorAll", "("])?;
            let css = self.css_literal()?;
            self.route_tokens(&[")", ".", "forEach", "("])?;
            let node = self.arrow_parameter()?;
            if scope.contains(&node) {
                return Err(self.err("节点参数不能遮蔽集合变量"));
            }
            self.expect('{')?;
            let mut locals = scope.clone();
            locals.push(node.clone());
            let suffix = self.collect_text(&mut locals, &node, &key)?;
            columns.push(Column { key, css, suffix });
            if columns.len() > 16 {
                return Err(self.err("每行最多采集 16 列"));
            }
            self.skip_ws();
        }
        if columns.is_empty() {
            return Err(self.err("需要采集至少一列"));
        }
        self.route_tokens(&[&target, ".", "push", "(", "{"])?;
        for (i, col) in columns.iter().enumerate() {
            if i > 0 {
                self.route_tokens(&[","])?;
            }
            self.route_tokens(&[&col.key])?;
        }
        self.route_tokens(&["}"])?;
        self.expect(')')?;
        self.callback_separator()?;
        self.route_tokens(&["}"])?;
        self.expect(')')?;
        self.callback_separator()?;
        self.skip_ws();
        if !self.eat_ident("return") {
            return Err(self.err("必须返回结果集合"));
        }
        let mark = self.i;
        self.skip_ws();
        if self.src[mark..self.i].contains(['\n', '\r', '\u{2028}', '\u{2029}'])
            || !self.eat_ident(&target)
        {
            return Err(self.err("必须原样返回结果集合"));
        }
        self.skip_ws();
        self.eat(';');
        self.skip_ws();
        if self.i != self.end {
            return Err(self.err("行采集函数不能有其他语句"));
        }
        *remaining = remaining
            .checked_sub(serde_json::to_vec(&columns).unwrap().len())
            .ok_or_else(|| self.err("行采集展开过大"))?;
        queries.push(Q::Rows(columns));
        Ok(CallbackRead::Dom {
            queries,
            field: F::Rows,
        })
    }
}
