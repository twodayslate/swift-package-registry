jest.mock('@muhgholy/search-query-parser', () => ({
  parse: jest.fn()
}))

const Sequelize = require('sequelize')
const { parse } = require('@muhgholy/search-query-parser')
const registerSearch = require('../lib/search')

beforeEach(() => {
  parse.mockClear()
})

function buildRouter () {
  const SequelizeModule = Sequelize
  const Package = { findAll: jest.fn().mockResolvedValue([]) }
  const sequelize = {
    fn: Sequelize.fn,
    json: jest.fn((value) => ({ json: value })),
    cast: jest.fn((value, type) => ({ cast: value, type })),
    where: jest.fn((left, right) => ({ left, right }))
  }

  const router = {
    db: { Sequelize: SequelizeModule, sequelize, Package },
    get: jest.fn()
  }

  registerSearch(router)

  const handler = router.get.mock.calls[0][1]
  return { handler, Package, sequelize, Sequelize: SequelizeModule }
}

test('builds advanced search conditions for multiple terms, tags, and negation', async () => {
  const afterDate = new Date('2024-01-01T00:00:00.000Z')
  parse.mockReturnValue([
    { type: 'text', value: 'networking', negated: false },
    { type: 'text', value: 'cache', negated: false },
    { type: 'label', value: 'swiftui', negated: false },
    { type: 'text', value: 'beta', negated: true },
    { type: 'stars', value: '>500', negated: false, size: { op: 'gt', bytes: 500 } },
    { type: 'after', value: '2024-01-01', negated: false, date: afterDate },
    { type: 'processing', value: 'false', negated: false }
  ])

  const { handler, Package, Sequelize, sequelize } = buildRouter()
  const req = { query: { term: 'networking cache topic:swiftui -beta stars:>500 after:2024-01-01 processing:false' } }
  const res = { render: jest.fn() }

  await handler(req, res)

  expect(parse).toHaveBeenCalledWith(
    'networking cache label:swiftui -beta stars:>500 after:2024-01-01 processing:false',
    expect.objectContaining({
      operators: expect.arrayContaining([expect.objectContaining({ name: 'stars' })])
    })
  )
  expect(Package.findAll).toHaveBeenCalledTimes(1)

  const where = Package.findAll.mock.calls[0][0].where
  const { Op } = Sequelize

  expect(where[Op.and]).toHaveLength(9)
  expect(where[Op.and]).toContainEqual({ [Op.or]: [{ error: null }, { error: '' }] })

  const textConditions = where[Op.and].filter((condition) => {
    if (!condition[Op.or]) {
      return false
    }
    return condition[Op.or].some((entry) => entry.left && entry.left.fn === 'COALESCE')
  })
  expect(textConditions).toHaveLength(2)

  const negatedCondition = where[Op.and].find((condition) => condition[Op.not])
  expect(negatedCondition).toBeDefined()
  expect(negatedCondition[Op.not][Op.or]).toBeDefined()

  const topicCondition = where[Op.and].find((condition) => condition.topics)
  expect(topicCondition.topics[Op.contains]).toEqual(['swiftui'])

  const processingCondition = where[Op.and].find((condition) => {
    if (!condition[Op.or]) {
      return false
    }
    return condition[Op.or].some((entry) => Object.prototype.hasOwnProperty.call(entry, 'processing'))
  })
  expect(processingCondition).toBeDefined()
  expect(processingCondition[Op.or]).toEqual(
    expect.arrayContaining([
      { processing: false },
      { processing: null }
    ])
  )

  expect(sequelize.where).toHaveBeenCalledWith(
    { cast: { json: 'info.stargazers_count' }, type: 'int' },
    { [Op.ne]: null, [Op.gt]: 500 }
  )
  expect(sequelize.where).toHaveBeenCalledWith(
    { cast: { json: 'info.pushed_at' }, type: 'timestamptz' },
    { [Op.ne]: null, [Op.gte]: afterDate }
  )
})

const { Op } = Sequelize
const noErrors = { [Op.or]: [{ error: null }, { error: '' }] }
const hasErrors = { [Op.and]: [{ error: { [Op.ne]: null } }, { error: { [Op.ne]: '' } }] }

test.each([
  ['', noErrors],
  ['swift', noErrors],
  ['swift error:yes', hasErrors],
  ['errors:yes', hasErrors],
  ['error:timeout', { error: { [Op.ne]: null, [Op.iLike]: '%timeout%' } }],
  ['(error:yes OR error:no)', { [Op.or]: [hasErrors, noErrors] }]
])('preserves the query "%s" and applies the expected error filter', async (term, expected) => {
  parse.mockImplementation(jest.requireActual('@muhgholy/search-query-parser').parse)
  const { handler, Package } = buildRouter()
  const res = { render: jest.fn() }
  await handler({ query: { term } }, res)

  expect(res.render).toHaveBeenCalledWith('search', expect.objectContaining({ term }))
  const conditions = Package.findAll.mock.calls[0][0].where[Op.and]
  expect(conditions).toContainEqual(expected)
  if (expected !== noErrors) {
    expect(conditions).not.toContainEqual(noErrors)
  }
})

test('the locked parser completes nested negation without blocking the server', () => {
  // Run in a subprocess so an infinite loop cannot hang the Jest worker.
  const { execFileSync } = require('child_process')
  const output = execFileSync(process.execPath, ['-e', `
    const { parse } = require('@muhgholy/search-query-parser')
    console.log(JSON.stringify(parse('-(alpha OR -(beta gamma))')))
  `], { encoding: 'utf8', timeout: 3000 })
  const [group] = JSON.parse(output)
  expect(group).toMatchObject({ type: 'group', negated: true })
  expect(group.terms[0].terms[1]).toMatchObject({ type: 'group', negated: true })
})
