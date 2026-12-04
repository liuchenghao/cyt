describe('厨房', () => {
  it('展示标题', () => {
    cy.visit('/')
    cy.get('h1').should('be.visible')
    cy.get('h1').should('contain', 'Kitchen')
    cy.contains('Kitchen').should('be.visible')
  })

  it('保存名字', () => {
    cy.visit('/')
    cy.get('#name').clear()
    cy.get('#name').type('Ada')
    cy.get('#name').should('have.value', 'Ada')
    cy.contains('button', 'Save').click()
    cy.get('#out').should('have.text', 'Saved Ada')
  })

  it.skip('跳过', () => {
    cy.get('#nope').click()
  })
})
