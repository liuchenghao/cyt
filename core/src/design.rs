use serde::Serialize;
use crate::spec::{parse_spec, Call};

#[derive(Debug, Clone, Serialize)]
pub struct CaseDesign {
    pub title: String,
    pub phases: Vec<DesignPhase>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DesignPhase {
    pub name: String,
    pub steps: Vec<String>,
    pub chains: Vec<Vec<String>>,
}

/// Describe the same runnable cases/hooks/commands the execution parser accepts. No source evaluation.
pub fn describe_spec(source: &str) -> Result<Vec<CaseDesign>, String> {
    let tests = parse_spec(source)?;
    if tests.is_empty() { return Err("规格没有可运行的用例".into()); }
    Ok(tests.iter().map(|test| {
        let phases = [("before", &test.before), ("beforeEach", &test.before_each), ("test", &test.commands),
            ("afterEach", &test.after_each), ("after", &test.after)].into_iter().filter_map(|(name, chains)| {
            let chains: Vec<Vec<String>> = chains.iter().map(|chain| chain.iter().map(describe_call).collect()).collect();
            let steps: Vec<String> = chains.iter().flatten().cloned().collect();
            (!steps.is_empty()).then(|| DesignPhase { name: name.into(), steps, chains })
        }).collect();
        CaseDesign { title: test.title(), phases }
    }).collect())
}

fn describe_call(call: &Call) -> String {
    let mut semantic=call.clone();
    for arg in &mut semantic.args { *arg=arg.replace(crate::spec::BASE_URL_MARK,"<baseUrl>"); }
    let mut label=semantic.label();
    let mut options=Vec::new();
    if call.force { options.push("force: true".to_string()); }
    if let Some(timeout)=call.timeout_ms { options.push(format!("timeout: {timeout} ms")); }
    if !options.is_empty() { label.push_str(&format!(" {{{}}}",options.join(", "))); }
    label
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn documentation_matches_parser_and_preserves_hooks_assertions_and_only_selection() {
        let source = "describe('page',()=>{beforeEach(()=>{cy.visit('/')});it('skipped',()=>{cy.get('aside')});it.only('title',()=>{cy.get('h1').should('have.text','Home')});afterEach(()=>{cy.clearCookies()})})";
        let cases = describe_spec(source).unwrap();
        assert_eq!(cases.len(), 1);
        assert_eq!(cases[0].title, "page / title");
        assert_eq!(cases[0].phases.iter().map(|phase|phase.name.as_str()).collect::<Vec<_>>(), vec!["beforeEach", "test", "afterEach"]);
        assert_eq!(cases[0].phases[0].steps, vec!["visit \"/\""]);
        assert!(cases[0].phases[1].steps[1].contains("have.text"));
        assert!(describe_spec("it('bad',()=>{cy.unsupported()})").is_err());
    }
    #[test]
    fn chains_and_action_options_are_preserved_in_documentation() {
        let cases=describe_spec("it('chain',()=>{cy.get('form').contains('Save')});it('separate',()=>{cy.get('form');cy.contains('Save')});it('options',()=>{cy.get('button',{timeout:123}).click({force:true})})").unwrap();
        assert_eq!(cases[0].phases[0].chains.len(),1);
        assert_eq!(cases[1].phases[0].chains.len(),2);
        assert_eq!(cases[0].phases[0].steps,cases[1].phases[0].steps);
        assert!(cases[2].phases[0].steps[0].contains("timeout: 123 ms"));
        assert!(cases[2].phases[0].steps[1].contains("force: true"));
        let base=describe_spec("it('base',()=>{cy.visit(Cypress.config('baseUrl'))})").unwrap();
        assert!(base[0].phases[0].steps[0].contains("<baseUrl>"));
        assert!(!base[0].phases[0].steps[0].contains("\\u0003"));
    }
}
