describe('缺失', () => {
  it('不存在的控件', () => {
    cy.visit('/')
    cy.get('#not-a-real-control').should('be.visible')
  })
})
