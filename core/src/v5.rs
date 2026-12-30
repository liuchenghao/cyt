//! Pure JSON evaluation for native V5 response plans.
use serde_json::{json, Map, Value};
use std::collections::HashMap;
#[derive(Clone)]
enum V {
    Json(Option<Value>),
    Builtin(String),
    Function(Value, HashMap<String, V>),
}
impl V {
    fn json(self) -> Result<Option<Value>, String> {
        if let Self::Json(v) = self {
            Ok(v)
        } else {
            Err("V5 结果必须为 JSON".into())
        }
    }
    fn truthy(&self) -> bool {
        match self {
            Self::Json(None | Some(Value::Null)) => false,
            Self::Json(Some(Value::Bool(b))) => *b,
            Self::Json(Some(Value::String(s))) => !s.is_empty(),
            Self::Json(Some(Value::Number(n))) => n.as_f64() != Some(0.),
            _ => true,
        }
    }
}
fn j(v: Value) -> V {
    V::Json(Some(v))
}
fn err<T>(message: &str) -> Result<T, String> {
    Err(message.into())
}
fn text(v: &V) -> Result<String, String> {
    match v {
        V::Json(None) => Ok("undefined".into()),
        V::Json(Some(Value::String(s))) => Ok(s.clone()),
        V::Json(Some(Value::Number(_))) => Ok(number(v)?.to_string()),
        V::Json(Some(v)) if v.is_null() || v.is_boolean() => Ok(v.to_string()),
        _ => err("V5 转换或拼接只支持标量"),
    }
}
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c| matches!(c, '\u{0009}'..='\u{000D}' | '\u{0020}' | '\u{00A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'))
}
fn number(v: &V) -> Result<i64, String> {
    let n = match v {
        V::Json(Some(Value::Number(n))) => n.as_f64(),
        V::Json(Some(Value::String(s))) => {
            if js_trim(s).is_empty() {
                Some(0.)
            } else {
                {
                    let decimal = regex::Regex::new(
                        r"^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$",
                    )
                    .unwrap();
                    if decimal.is_match(js_trim(s)) {
                        js_trim(s).parse().ok()
                    } else {
                        None
                    }
                }
            }
        }
        V::Json(Some(Value::Bool(v))) => Some(if *v { 1. } else { 0. }),
        V::Json(Some(Value::Null)) => Some(0.),
        _ => None,
    }
    .filter(|n| n.is_finite() && n.fract() == 0. && n.abs() <= 9_007_199_254_740_991.0)
    .ok_or("V5 Number 需要安全整数")?;
    Ok(n as i64)
}
struct Eval {
    left: usize,
    reply: Option<Value>,
}
impl Eval {
    fn expr(&mut self, a: &Value, env: &HashMap<String, V>) -> Result<V, String> {
        self.left = self.left.checked_sub(1).ok_or("V5 计划超过 20000 步")?;
        let out = match a["op"].as_str().unwrap_or("") {
            "lit" => j(a["value"].clone()),
            "undefined" => V::Json(None),
            "var" => env
                .get(a["name"].as_str().ok_or("缺少变量名")?)
                .cloned()
                .ok_or("V5 未声明变量")?,
            "builtin" => V::Builtin(a["name"].as_str().unwrap_or("").into()),
            "lambda" => V::Function(a.clone(), env.clone()),
            "array" => {
                let mut items = vec![];
                for x in a["items"].as_array().ok_or("缺少数组")? {
                    items.push(
                        self.expr(x, env)?
                            .json()?
                            .ok_or("V5 响应数组不能含 undefined")?,
                    );
                }
                j(Value::Array(items))
            }
            "object" => {
                let mut map = Map::new();
                for pair in a["fields"].as_array().ok_or("缺少对象字段")? {
                    let key = pair[0].as_str().ok_or("字段名无效")?;
                    if let Some(v) = self.expr(&pair[1], env)?.json()? {
                        map.insert(key.into(), v);
                    }
                }
                j(Value::Object(map))
            }
            "member" => {
                let target = self
                    .expr(&a["target"], env)?
                    .json()?
                    .ok_or("V5 读取中间字段为 undefined")?;
                let key = text(&self.expr(&a["key"], env)?)?;
                if matches!(key.as_str(), "__proto__" | "constructor" | "prototype") {
                    return err("V5 禁止原型字段");
                }
                V::Json(match &target {
                    Value::Null => return err("V5 读取中间字段为 null"),
                    Value::Object(m) => m.get(&key).cloned(),
                    Value::Array(a) if key == "length" => Some(json!(a.len())),
                    Value::String(s) if key == "length" => Some(json!(s.encode_utf16().count())),
                    Value::Array(a) => key
                        .parse::<usize>()
                        .ok()
                        .filter(|i| i.to_string() == key)
                        .and_then(|i| a.get(i).cloned()),
                    Value::String(s) => key
                        .parse::<usize>()
                        .ok()
                        .filter(|i| i.to_string() == key)
                        .and_then(|i| s.encode_utf16().nth(i))
                        .map(|c| {
                            String::from_utf16(&[c])
                                .map(|s| json!(s))
                                .map_err(|_| "V5 不支持单独读取代理字符".to_string())
                        })
                        .transpose()?,
                    _ => None,
                })
            }
            "unary" => {
                let v = self.expr(&a["value"], env)?;
                if a["name"] == "!" {
                    j(json!(!v.truthy()))
                } else {
                    {
                        if !matches!(&v, V::Json(Some(Value::Number(_)))) {
                            return err("V5 取负需要数值");
                        }
                        j(json!(-number(&v)?))
                    }
                }
            }
            "conditional" => {
                let test = self.expr(&a["test"], env)?;
                self.expr(&a[if test.truthy() { "yes" } else { "no" }], env)?
            }
            "binary" => {
                let l = self.expr(&a["left"], env)?;
                let op = a["name"].as_str().ok_or("缺少运算符")?;
                if op == "&&" {
                    if l.truthy() {
                        self.expr(&a["right"], env)?
                    } else {
                        l
                    }
                } else if op == "||" {
                    if l.truthy() {
                        l
                    } else {
                        self.expr(&a["right"], env)?
                    }
                } else {
                    let r = self.expr(&a["right"], env)?;
                    match op {
                        "===" | "!==" => {
                            let x = l.clone().json()?;
                            let y = r.clone().json()?;
                            if (x.as_ref().is_some_and(|v| v.is_array() || v.is_object())
                                || y.as_ref().is_some_and(|v| v.is_array() || v.is_object()))
                                && x.as_ref().is_some_and(|v| !v.is_null())
                                && y.as_ref().is_some_and(|v| !v.is_null()) {
                                return err("V5 表达式等式仅支持标量或空值存在性比较");
                            }
                            let same = if matches!(
                                (&x, &y),
                                (Some(Value::Number(_)), Some(Value::Number(_)))
                            ) {
                                number(&l)? == number(&r)?
                            } else {
                                x == y
                            };
                            j(json!(same == (op == "===")))
                        }
                        "==" | "!=" => {
                            if r.clone().json()?.is_some_and(|v| !v.is_null()) {
                                return err("V5 宽松比较仅支持 null");
                            }
                            j(json!(
                                l.clone().json()?.is_none_or(|v| v.is_null()) == (op == "==")
                            ))
                        }
                        "+" if matches!(&l, V::Json(Some(Value::String(_))))
                            || matches!(&r, V::Json(Some(Value::String(_)))) =>
                        {
                            j(json!(text(&l)? + &text(&r)?))
                        }
                        "+" | "-" | "*" | "/" | "%" => {
                            if !matches!(&l, V::Json(Some(Value::Number(_))))
                                || !matches!(&r, V::Json(Some(Value::Number(_))))
                            {
                                return err("V5 算术需要数值");
                            }
                            let x = number(&l)?;
                            let y = number(&r)?;
                            let n = match op {
                                "+" => x.checked_add(y),
                                "-" => x.checked_sub(y),
                                "*" => x.checked_mul(y),
                                "/" => {
                                    if y != 0 && x % y == 0 {
                                        x.checked_div(y)
                                    } else {
                                        None
                                    }
                                }
                                _ => x.checked_rem(y),
                            }
                            .filter(|n| n.unsigned_abs() <= 9_007_199_254_740_991)
                            .ok_or("V5 算术需要安全整数且除数非零")?;
                            j(json!(n))
                        }
                        ">" | ">=" | "<" | "<=" => {
                            let order = match (&l, &r) {
                                (
                                    V::Json(Some(Value::String(x))),
                                    V::Json(Some(Value::String(y))),
                                ) => x.encode_utf16().cmp(y.encode_utf16()),
                                (
                                    V::Json(Some(Value::Number(_))),
                                    V::Json(Some(Value::Number(_))),
                                ) => number(&l)?.cmp(&number(&r)?),
                                _ => return err("V5 关系比较需要同类型数值或文本"),
                            };
                            j(json!(match op {
                                ">" => order.is_gt(),
                                ">=" => !order.is_lt(),
                                "<" => order.is_lt(),
                                _ => !order.is_gt(),
                            }))
                        }
                        _ => return err("V5 不支持此运算符"),
                    }
                }
            }
            "call" | "method" => {
                let target = self.expr(&a["target"], env)?;
                let mut args = vec![];
                for arg in a["args"].as_array().ok_or("缺少参数")? {
                    args.push(self.expr(arg, env)?)
                }
                if a["op"] == "call" {
                    self.call(target, args)?
                } else {
                    self.method(target, a["name"].as_str().unwrap_or(""), args)?
                }
            }
            _ => return err("V5 未知表达式"),
        };
        if let V::Json(Some(v)) = &out {
            if v.to_string().len() > 1024 * 1024 {
                return err("V5 结果超过 1 MiB");
            }
        }
        Ok(out)
    }
    fn call(&mut self, fun: V, args: Vec<V>) -> Result<V, String> {
        match fun {
            V::Builtin(n) => {
                if args.len() != 1 {
                    return err("V5 转换需要一个参数");
                }
                match n.as_str() {
                    "String" => Ok(j(json!(text(&args[0])?))),
                    "Number" => Ok(j(json!(number(&args[0])?))),
                    "Boolean" => {
                        if matches!(
                            &args[0],
                            V::Json(Some(Value::Object(_) | Value::Array(_)))
                                | V::Builtin(_)
                                | V::Function(_, _)
                        ) {
                            return err("V5 转换只支持标量");
                        }
                        Ok(j(json!(args[0].truthy())))
                    }
                    _ => err("V5 不支持此调用"),
                }
            }
            V::Function(ast, mut local) => {
                for (i, name) in ast["params"]
                    .as_array()
                    .ok_or("函数参数无效")?
                    .iter()
                    .enumerate()
                {
                    let n = name.as_str().ok_or("函数参数名无效")?;
                    local.insert(
                        n.into(),
                        args.get(i).cloned().unwrap_or_else(|| {
                            ast["defaults"]
                                .get(n)
                                .cloned()
                                .map(j)
                                .unwrap_or(V::Json(None))
                        }),
                    );
                }
                self.body(&ast["body"], &mut local)
            }
            _ => err("V5 只能调用纯函数"),
        }
    }
    fn method(&mut self, target: V, name: &str, args: Vec<V>) -> Result<V, String> {
        if name=="reply" {
            if self.reply.is_some()||args.len()!=1{return err("V6 每次请求只能 reply 一次")}
            let reply=args[0].clone().json()?.ok_or("reply 不能为 undefined")?;
            check_reply(&reply)?;self.reply=Some(reply);return Ok(V::Json(None))
        }
        if let V::Builtin(n) = &target {
            if n == "Array" && name == "from" {
                let length = args
                    .first()
                    .cloned()
                    .ok_or("Array.from 缺少长度")?
                    .json()?
                    .and_then(|v| v.get("length").cloned())
                    .and_then(|v| v.as_u64())
                    .filter(|n| *n <= 1000)
                    .ok_or("Array.from 长度必须为 0..1000")?;
                if args.len() != 2 {
                    return err("Array.from 需要纯映射函数");
                }
                let mut out = vec![];
                for i in 0..length {
                    out.push(
                        self.call(args[1].clone(), vec![V::Json(None), j(json!(i))])?
                            .json()?
                            .ok_or("V5 响应数组不能含 undefined")?,
                    );
                }
                return Ok(j(Value::Array(out)));
            }
            if n == "JSON" && name == "stringify" && args.len() == 1 {
                return Ok(V::Json(
                    args[0].clone().json()?.map(|v| json!(v.to_string())),
                ));
            }
            return err("V5 不支持内建方法");
        }
        let value = target.json()?.ok_or("V5 方法目标为 undefined")?;
        match (&value, name) {
            (Value::String(s), "trim") if args.is_empty() => Ok(j(json!(js_trim(s)))),
            (Value::String(s), "includes") if args.len() == 1 => {
                Ok(j(json!(s.contains(&text(&args[0])?))))
            }
            (Value::Array(a), "map" | "filter") if args.len() == 1 => {
                if a.len() > 1000 {
                    return err("数组超过 1000 项");
                }
                let mut out = vec![];
                for (i, v) in a.iter().enumerate() {
                    let result = self.call(args[0].clone(), vec![j(v.clone()), j(json!(i))])?;
                    if name == "map" {
                        out.push(result.json()?.unwrap_or(Value::Null))
                    } else if result.truthy() {
                        out.push(v.clone())
                    }
                }
                Ok(j(Value::Array(out)))
            }
            _ => err("V5 响应中不支持此方法"),
        }
    }
    fn statements(&mut self,body:&Value,env:&mut HashMap<String,V>)->Result<Option<V>,String>{
        for s in body.as_array().ok_or("缺少响应计划语句")? {
            self.left=self.left.checked_sub(1).ok_or("V6 计划超过 20000 步")?;
            let result=(||->Result<Option<V>,String>{
                let name=s["name"].as_str().unwrap_or("");
                match s["op"].as_str(){
                    Some("declare"|"assign")=>{let v=self.expr(&s["value"],env)?;env.insert(name.into(),v);},
                    Some("return")=>return Ok(Some(self.expr(&s["value"],env)?)),
                    Some("if")=>{
                        let condition=self.expr(&s["test"],env)?.truthy();
                        // Copy lexical declarations, propagate existing mutable values only.
                        let mut child=env.clone();
                        let result=self.statements(&s[if condition{"yes"}else{"no"}],&mut child)?;
                        for (k,v) in env.iter_mut(){if let Some(value)=child.remove(k){*v=value}}
                        if result.is_some(){return Ok(result)}
                    },
                    Some("write")=>{
                        if s["target"]["op"]!="var"{return err("V6 响应只能写入捕获对象的直接字段")}
                        let target=s["target"]["name"].as_str().ok_or("缺少对象名")?;
                        let key=text(&self.expr(&s["key"],env)?)?;
                        if ["__proto__","prototype","constructor"].contains(&key.as_str()){return err("禁止原型字段")}
                        let value=self.expr(&s["value"],env)?.json()?;
                        let mut data=env.get(target).cloned().ok_or("对象未声明")?.json()?.ok_or("对象未定义")?;
                        let map=data.as_object_mut().ok_or("V6 字段写入需要对象")?;
                        if map.len()>=64&&!map.contains_key(&key){return err("V6 状态对象超过 64 项")}
                        if let Some(value)=value{map.insert(key,value);}else{map.remove(&key);}
                        env.insert(target.into(),j(data));
                    },
                    Some("expr")=>{
                        let e=&s["value"];
                        if e["op"]=="method"&&matches!(e["name"].as_str(),Some("push"|"add")) {
                            if e["target"]["op"]!="var"{return err("V6 只能追加声明的数组")}
                            let target=e["target"]["name"].as_str().ok_or("缺少数组名")?;
                            let mut value=env.get(target).cloned().ok_or("数组未声明")?.json()?.ok_or("数组未定义")?;
                            let items=value.as_array_mut().ok_or("push 需要数组")?;
                            for arg in e["args"].as_array().ok_or("缺少 push 参数")? {
                                let item=self.expr(arg,env)?.json()?.ok_or("请求历史不能含 undefined")?;
                                if e["name"]=="add" && items.contains(&item) {continue;}
                                if items.len()>=64{return err("请求采集历史超过 64 条")}
                                items.push(item);
                            }
                            if value.to_string().len()>1024*1024{return err("请求采集历史超过 1 MiB")}
                            env.insert(target.into(),j(value));
                        }else{self.expr(e,env)?;}
                    },
                    _=>return err("V6 响应计划不支持此语句")
                };Ok(None)
            })();
            match result {Ok(Some(v))=>return Ok(Some(v)),Ok(None)=>(),Err(e)=>return Err(if let Some(line)=s["line"].as_u64(){format!("第 {line} 行：{e}")}else{e})}
        };Ok(None)
    }
    fn body(&mut self,body:&Value,env:&mut HashMap<String,V>)->Result<V,String>{
        self.statements(body,env)?.ok_or("V5 响应计划缺少返回值".into())
    }

}
pub(crate) fn response(program: &Value, query: Value, body: Value) -> Result<Value, String> {
    let name = program["parameter"].as_str().ok_or("缺少请求参数")?;
    let mut env = HashMap::from([(name.to_owned(), j(json!({"query":query,"body":body})))]);
    Eval { left: 20000, reply: None }
        .body(&program["body"], &mut env)?
        .json()?
        .ok_or("响应不能为 undefined".into())
}

pub(crate) fn stateful_response(program:&Value,query:Value,body:Value,states:&mut HashMap<usize,Value>)->Result<Value,String>{
    let name=program["parameter"].as_str().ok_or("缺少请求参数")?;
    let mut env=HashMap::from([(name.to_owned(),j(json!({"query":query,"body":body})))]);
    let bindings=program["states"].as_array().ok_or("缺少响应状态")?;
    for binding in bindings {
        let slot=binding["slot"].as_u64().ok_or("状态槽无效")? as usize;
        let value=states.get(&slot).unwrap_or(&binding["initial"]).clone();
        env.insert(binding["name"].as_str().ok_or("状态名无效")?.into(),j(value));
    }
    let mut eval=Eval{left:20000,reply:None};
    eval.statements(&program["body"],&mut env)?;
    let reply=eval.reply.ok_or("V6 拦截缺少 reply")?;
    check_reply(&reply)?;
    // Validate every state before committing any state.
    let mut pending = Vec::new();
    for binding in bindings {
        let value=env[binding["name"].as_str().unwrap()].clone().json()?.ok_or("状态不能为 undefined")?;
        if value.to_string().len()>1024*1024{return err("V6 状态超过 1 MiB")}
        let initial=&binding["initial"];
        if (initial.is_number() && !value.as_i64().is_some_and(|n|n.unsigned_abs()<=9_007_199_254_740_991))
            || (initial.is_boolean() && !value.is_boolean())
            || (initial.is_array() && !value.is_array())
            || (initial.is_object() && !value.is_object()) {return err("V6 状态类型不能改变")}
        pending.push((binding["slot"].as_u64().unwrap() as usize,value));
    }
    states.extend(pending);
    Ok(reply)
}

pub(crate) fn check_reply(reply: &Value) -> Result<(), String> {
    crate::runner_api::check_response(&reply.to_string())?;
    if reply.to_string().len() > 1024 * 1024
        || reply
            .get("statusCode")
            .and_then(Value::as_u64)
            .is_some_and(|n| n < 200)
        || reply
            .get("delay")
            .and_then(Value::as_u64)
            .is_some_and(|n| n > 300000)
    {
        return err("V5 动态响应状态需为 200..599、延迟最多 300000 ms、结果最多 1 MiB");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn plan() -> Value {
        let source = r#"
            const Row=(id,name)=>({id,name})
            it('dynamic',()=>{cy.intercept('GET','/rows*',req=>{
                const count=Number(req.query.n)
                const rows=Array.from({length:count},(_,i)=>Row(i+1,'row'+i))
                req.reply({body:{rows,total:rows.length},delay:5,statusCode:201})
            })})
        "#;
        let parsed = crate::spec::parse_with_tasks(source).unwrap();
        let raw = &parsed[0].commands[0][0].args[2];
        serde_json::from_str(raw.strip_prefix('\u{8}').unwrap()).unwrap()
    }
    #[test]
    fn dynamic_native_responses_keep_bounds_types_and_reply_validation() {
        let plan = plan();
        for (n, len) in [("0", 0), ("3", 3), ("1e3", 1000), ("", 0), ("\u{feff}", 0)] {
            let reply = response(&plan, json!({"n":n}), json!("")).unwrap();
            check_reply(&reply).unwrap();
            assert_eq!(reply["body"]["rows"].as_array().unwrap().len(), len);
            assert_eq!(reply["body"]["total"], len);
            if len > 0 {
                assert_eq!(reply["body"]["rows"][len - 1]["id"], len);
            }
        }
        for n in [
            json!("-1"),
            json!("1001"),
            json!("1.5"),
            json!("0x10"),
            json!("Infinity"),
            json!("9007199254740992"),
            json!(["1", "2"]),
        ] {
            assert!(response(&plan, json!({"n":n}), json!("")).is_err(), "{n}");
        }
        for reply in [
            json!({"body":{},"delay":300001}),
            json!({"body":{},"statusCode":199}),
            json!({"body":{},"statusCode":600}),
            json!({"body":{},"extra":0}),
            json!({"statusCode":200}),
        ] {
            assert!(check_reply(&reply).is_err(), "{reply}");
        }
    }
}

#[cfg(test)]
mod v6_tests {
    use super::*;
    #[test]
    fn v6_presence_checks_compare_objects_with_null_or_undefined_without_coercion() {
        let env=HashMap::from([("value".into(),j(json!({"cookie":"present"}))) ]);
        for absent in [json!({"op":"lit","value":null}),json!({"op":"undefined"})] {
            for name in ["===","!=="] {
                for reversed in [false,true] {
                    let value=json!({"op":"var","name":"value"});
                    let (left,right)=if reversed {(absent.clone(),value)}else{(value,absent.clone())};
                    let ast=json!({"op":"binary","name":name,"left":left,"right":right});
                    let result=Eval{left:20000,reply:None}.expr(&ast,&env).unwrap().json().unwrap();
                    assert_eq!(result,Some(json!(name=="!==")));
                }
            }
        }
        let ast=json!({"op":"binary","name":"===","left":{"op":"var","name":"value"},"right":{"op":"var","name":"value"}});
        assert!(Eval{left:20000,reply:None}.expr(&ast,&env).err().unwrap().contains("仅支持标量"));
    }
    fn compile(source:&str)->Value {
        let parsed=crate::spec::parse_with_tasks(source).unwrap();
        parsed[0].commands.iter().flatten().find_map(|call|call.args.get(2).and_then(|raw|raw.strip_prefix('\u{8}')).map(|raw|serde_json::from_str(raw).unwrap())).unwrap()
    }
    #[test]
    fn v6_state_commits_are_atomic_and_keep_declared_scalar_types() {
        let mut plan=compile("it('state',()=>{let n=0;let q=null;cy.intercept('POST','/x',r=>{n++;q=r.body;r.reply({body:n})})})");
        plan["states"].as_array_mut().unwrap().sort_by_key(|b|if b["name"]=="n" {0}else{1});
        let bindings=plan["states"].as_array().unwrap();
        let mut states:HashMap<usize,Value>=bindings.iter().map(|b|(b["slot"].as_u64().unwrap() as usize,b["initial"].clone())).collect();
        let before=states.clone();
        assert!(stateful_response(&plan,json!({}),json!("x".repeat(1024*1024)),&mut states).unwrap_err().contains("1 MiB"));
        assert_eq!(states,before,"a later invalid state must not commit an earlier counter");
        let result=stateful_response(&plan,json!({}),json!({"ok":true}),&mut states).unwrap();
        assert_eq!(result["body"],1);
        let bool_plan=compile("it('state',()=>{let flag=false;cy.intercept('GET','/x',r=>{flag=Number(r.query.n);r.reply({body:{flag:flag}})})})");
        let mut empty=HashMap::new();
        assert!(stateful_response(&bool_plan,json!({"n":"1"}),json!(""),&mut empty).unwrap_err().contains("类型不能改变"));
        assert!(empty.is_empty());
    }
    #[test]
    fn v6_set_at_capacity_accepts_duplicates_and_rejects_new_members() {
        let plan=compile("it('state',()=>{const types=new Set();cy.intercept('GET','/x',r=>{types.add(String(r.query.type));r.reply({body:1})})})");
        let slot=plan["states"][0]["slot"].as_u64().unwrap() as usize;
        let mut states=HashMap::from([(slot,json!((0..64).map(|n|n.to_string()).collect::<Vec<_>>()))]);
        let before=states.clone();
        stateful_response(&plan,json!({"type":"0"}),json!(""),&mut states).unwrap();
        assert_eq!(states,before);
        assert!(stateful_response(&plan,json!({"type":"new"}),json!(""),&mut states).unwrap_err().contains("64 条"));
        assert_eq!(states,before);
    }
}
