const expected = 42
const rows = [{id:expected,active:false,note:null}]
beforeEach(() => {
  cy.wrap(rows).as('rows')
  cy.visit('/')
})
it('reuses one completed exchange without resubmitting', () => {
  cy.intercept('GET','/items.json').as('items')
  cy.get('#save').as('save').click()
  cy.wait('@items',{timeout:3000}).as('result').then((r) => {
    expect(r.request.method).to.equal('GET')
    expect(r.request.url).to.include('/items.json')
    expect(r.response.statusCode).to.eq(200)
    expect(r.response.body.rows[0].id).to.eq(expected)
  })
  cy.get('@result').its('response.body').as('body')
  cy.get('@body').its('rows.0.id').should('eq',42)
  cy.get('@result').its('response.statusCode').should('be.gt',199)
  cy.get('@items.all').should('have.length',1)
  cy.get('#result').should('have.text','42')
  cy.get('output').should('have.text','1')
})
it('typed arrays from hooks and nested wrap', () => {
  cy.get('@rows').should(r => {
    expect(r).to.have.length(1)
    expect(r[0].active).to.eq(false)
    expect(r[0].note).to.be.null
    expect(r[0].absent).to.be.undefined
  }).its('0.id').should('eq',42)
  cy.wrap({data:rows}).as('obj').its('data').its('length').should('eq',1)
  cy.get('@obj').its('data.0').should('have.property','active',false)
  cy.wrap('false').should('not.eq',false)
  cy.wrap(null).should('be.null')
  cy.wrap(3).then(n => { expect(n).to.be.greaterThan(2) }).should('eq',3)
})
it('requeries an alias after DOM replacement without replaying clicks', () => {
  cy.get('#result').as('result').invoke('text').as('text')
  cy.get('#refresh').click().as('refresh')
  cy.get('.absent',{timeout:100}).as('absent').should(el => {
    expect(el).to.not.exist
    expect(el.length).to.eq(0)
  })
  cy.get('@absent',{timeout:100}).should(el => expect(el).to.have.length(0))
  cy.get('@result').should(($p) => {
    expect($p.length).to.eq(1)
    expect($p).to.have.class('done')
    expect($p).to.have.text('ready')
  }).should('be.visible')
  cy.get('@text').should(t => expect(t).to.eq('ready'))
  cy.get('@refresh').should('have.text','Refresh')
  cy.get('output').should('have.text','1')
})
it('a later failed assertion is not discarded', () => {
  cy.intercept('GET','/items.json').as('items')
  cy.get('#save').click()
  cy.wait('@items',{timeout:3000}).then(r => {
    expect(r.response.statusCode).to.eq(200)
    expect(r.response.body.rows[0].id).to.eq(999)
  })
})
it('cannot satisfy callback assertions at different times', () => {
  cy.get('#refresh').click()
  cy.get('#result',{timeout:800}).invoke('text').should(t => {
    expect(t).to.eq('loading')
    expect(t).to.eq('ready')
  })
})
it('wrapped boolean is not a string', () => {
  cy.get('@rows').its('0.active').should('eq','false')
})
