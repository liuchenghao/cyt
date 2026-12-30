beforeEach(()=>{cy.visit('/')})
it('advances to the yielded text',()=>{
  const link=cy.get('#quote')
  link.should('have.attr','href')
  link.should('eq','/quote')
  link.should('contain','quote')
})
it('finishes the variable before reading its user alias',()=>{
  const link=cy.get('#quote').as('link')
  link.should('have.attr','href','/quote')
  link.should('have.class','quote')
  link.invoke('attr','href').should('eq','/quote')
  link.should('eq','/quote')
  cy.get('@link').should('have.class','quote')
})
it('does not replay actionful initializers',()=>{
  const button=cy.get('#count').click()
  button.should('have.text','Count')
  button.should('have.text','Count')
  button.should('have.attr','data-count','1')
  button.click()
  button.should('have.attr','data-count','2')
  cy.get('output').should('have.text','2')
})
it('keeps helper invocations and local loop slots independent',()=>{
  function inspect(){
    const link=cy.get('#quote')
    link.should('have.attr','href')
    link.should('eq','/quote')
  }
  inspect()
  inspect()
  for(const selector of ['#quote','#other']){
    const link=cy.get(selector)
    link.should('exist')
    link.should('have.attr','href')
  }
})
it('initializes the same variable name independently in another case',()=>{
  const link=cy.get('#other')
  link.should('have.attr','href')
  link.should('eq','/other')
  cy.get('output').should('have.text','0')
})
it('defers existence for adjacent absence assertions',()=>{
  const missing=cy.get('#missing')
  missing.should('not.exist')
  const empty=cy.get('.absent')
  empty.should('have.length',0)
})
it('stops before tasks after a failed variable assertion',()=>{
  const link=cy.get('#quote',{timeout:60})
  link.should('have.attr','href')
  link.should('eq','/wrong')
  cy.task('never','must not execute')
})
it('preserves the query timeout across statements',()=>{
  const status=cy.get('#status',{timeout:60})
  status.should('have.text','ready')
  cy.task('never','must not execute')
})
