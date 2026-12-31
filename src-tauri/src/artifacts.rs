use super::*;

fn analyze(project: &Value) -> Result<(Vec<Value>, Value), String> {
    let files = project["files"].as_array().ok_or("项目未包含文件")?;
    let mut design = Vec::new();
    let mut checks = Vec::new();
    for file in files {
        let path = file["path"].as_str().ok_or("项目文件路径无效")?;
        if !path.contains(".cy.") { continue; }
        let cases = ttt_core::describe_spec(file["content"].as_str().ok_or("规格内容无效")?)
            .map_err(|error| format!("{path}: {error}"))?;
        let tests: Vec<String> = cases.iter().map(|case|case.title.clone()).collect();
        checks.push(json!({"path":path,"ok":true,"tests":tests}));
        design.push(json!({"path":path,"cases":cases}));
    }
    if design.is_empty() { return Err("项目没有可生成文档的规格".into()); }
    Ok((design,json!({"ok":true,"files":checks})))
}

pub(super) fn prepare_project(state: &AppState, project_id: &str, refresh_documents: bool) -> Result<Value, String> {
    let project = state.ai.request(state,"ai_project_get",json!({"projectId":project_id}))?;
    // A direct prepare request must not turn a documentation-only parse into approval to save.
    for file in project["files"].as_array().ok_or("项目未包含文件")? {
        let path = file["path"].as_str().ok_or("项目文件路径无效")?;
        if path.contains(".cy.") {
            ttt_core::validate_spec(file["content"].as_str().ok_or("规格内容无效")?)
                .map_err(|error| format!("{path}: {error}"))?;
        }
    }
    let (design, validation) = analyze(&project)?;
    let mut result = if !refresh_documents && project["artifacts"].as_array().is_some_and(|files|files.len()>=4) { project }
        else { state.ai.request(state,"ai_project_build",json!({"projectId":project_id,"design":design}))? };
    result["validation"] = validation;
    Ok(result)
}

pub(super) fn saved_project_documents(state: &AppState, project: &str) -> Result<Value,String> {
    let saved = state.ai.request(state,"ai_saved_project_get",json!({"project":project}))?;
    let info=load_project(Path::new(saved["project"].as_str().ok_or("项目目录无效")?))?;
    let mut recorded:Vec<String>=saved["files"].as_array().ok_or("规格清单无效")?.iter().map(|file|file["path"].as_str().unwrap_or("").to_owned()).collect();
    recorded.sort();
    let mut current=info.specs.clone();current.sort();
    if recorded!=current || saved["baseUrl"].as_str().unwrap_or("")!=info.base_url.as_deref().unwrap_or("") {
        return Err("当前规格清单或 baseUrl 已偏离原批次，请重新生成批次，避免使用过期流程文档".into());
    }
    let (design,_) = analyze(&saved)?;
    state.ai.request(state,"ai_saved_project_build",json!({"project":saved["project"],"revision":saved["revision"],"design":design}))
}

#[tauri::command]
pub(super) async fn generate_project_documents(state: State<'_,Arc<AppState>>,project: String) -> Result<Value,String> {
    let state=Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move||saved_project_documents(&state,&project)).await.map_err(|error|error.to_string())?
}
