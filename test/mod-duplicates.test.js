const Sequelize = require('sequelize')
const ejs = require('ejs')
const duplicatePackages = require('../lib/duplicate-packages')
const registerMod = require('../lib/mod')

const schema = `mod_duplicates_${process.pid}_${Date.now()}`
const sequelize = new Sequelize(process.env.POSTGRESQL_SERVER || 'postgres://localhost:5432/spr', {
  logging: false,
  define: { schema, tableName: 'packages' }
})
const Package = require('../models/package')(sequelize, Sequelize.DataTypes)
const router = { db: { sequelize, Sequelize, Package }, get: jest.fn(), post: jest.fn() }
registerMod(router)
const get = router.get.mock.calls.find(([path]) => path === '/mod/duplicates')[1]

beforeAll(async () => {
  await sequelize.createSchema(schema)
  await Package.sync()
})

beforeEach(async () => Package.truncate({ restartIdentity: true }))

afterAll(async () => {
  await sequelize.dropSchema(schema, { cascade: true })
  await sequelize.close()
})

function record (githubId, name, overrides = {}) {
  return { github_id: githubId, info: { full_name: name }, processing: false, ...overrides }
}

async function page (user = { isMod: true }, term = '') {
  const res = { status: jest.fn(), redirect: jest.fn(), render: jest.fn() }
  const next = jest.fn()
  await get({ user, query: { term } }, res, next)
  return { res, next }
}

test('groups a shared GitHub ID even when repository names differ', async () => {
  await Package.bulkCreate([
    record('9007199254740993', 'old/name', { error: 'Parsing failed' }),
    record('9007199254740993', 'new/name', { processing: true }),
    record('9007199254740994', 'unrelated/name')
  ])
  const groups = await duplicatePackages(Package)
  expect(groups).toHaveLength(1)
  expect(groups[0].matches).toEqual([{ kind: 'github_id', value: '9007199254740993' }])
  expect(groups[0].packages.map(pkg => pkg.id)).toEqual([1, 2])
  expect(groups[0].packages.map(pkg => pkg.github_id)).toEqual(['9007199254740993', '9007199254740993'])
  expect(groups[0].packages[0].error).toBe('Parsing failed')
  expect(groups[0].packages[1].processing).toBe(true)
  expect(await Package.count()).toBe(3)
})

test.each([123, '9007199254740993'])('groups renamed legacy repositories using info.id %j', async githubId => {
  await Package.bulkCreate([
    record(githubId, 'owner/renamed'),
    record(null, 'owner/original', { info: { id: githubId, full_name: 'owner/original' } }),
    record(null, undefined, { info: { id: String(githubId) } }),
    record(456, 'unrelated/repo')
  ])
  const { res } = await page({ isMod: true }, 'owner/original')
  const data = res.render.mock.calls[0][1]
  expect(data.groups).toHaveLength(1)
  expect(data.groups[0].matches).toEqual([{ kind: 'github_id', value: String(githubId) }])
  expect(data.groups[0].packages.map(pkg => pkg.id)).toEqual([1, 2, 3])
  expect(data.groups[0].packages.map(pkg => pkg.github_id)).toEqual(Array(3).fill(String(githubId)))
  const html = await ejs.renderFile('views/mod-duplicates.ejs', data)
  expect(html).toContain('owner/renamed')
  expect(html).toContain('owner/original')
  expect(html).toContain('GitHub repository ID:</strong> ' + githubId)
  expect(html).not.toContain('<td>Unknown</td>')
})

test('prefers the github_id column over conflicting repository metadata', async () => {
  await Package.bulkCreate([
    record(10, 'owner/first', { info: { id: 20, full_name: 'owner/first' } }),
    record(20, 'owner/second'),
    record(null, 'owner/legacy', { info: { id: 20, full_name: 'owner/legacy' } })
  ])
  const groups = await duplicatePackages(Package)
  expect(groups).toHaveLength(1)
  expect(groups[0].matches).toEqual([{ kind: 'github_id', value: '20' }])
  expect(groups[0].packages.map(pkg => pkg.id)).toEqual([2, 3])
})

test('missing and blank legacy IDs never form duplicate groups', async () => {
  await Package.bulkCreate([undefined, null, '', '   '].flatMap(id => [
    record(null, undefined, { info: { id } }),
    record(null, undefined, { info: { id } })
  ]))
  expect(await duplicatePackages(Package)).toEqual([])
})

test('matches names ignoring case and whitespace, including missing or conflicting GitHub IDs', async () => {
  await Package.bulkCreate([
    record(10, 'Owner/Repo'), record(null, 'owner/repo'), record(20, ' OWNER/REPO '),
    record(30, 'other/repo'), record(40, 'owner/other')
  ])
  const groups = await duplicatePackages(Package)
  expect(groups).toHaveLength(1)
  expect(groups[0].matches).toEqual([{ kind: 'full_name', value: 'owner/repo' }])
  expect(groups[0].packages.map(pkg => pkg.id)).toEqual([1, 2, 3])
})

test('merges identical groups and shows both matching identities', async () => {
  await Package.bulkCreate([record(10, 'owner/repo'), record(10, 'OWNER/REPO')])
  const groups = await duplicatePackages(Package)
  expect(groups).toHaveLength(1)
  expect(groups[0].matches).toEqual([
    { kind: 'full_name', value: 'owner/repo' },
    { kind: 'github_id', value: '10' }
  ])
  expect(groups[0].packages.map(pkg => pkg.id)).toEqual([1, 2])
})

test('preserves overlapping groups when the matching records differ', async () => {
  await Package.bulkCreate([record(10, 'old/repo'), record(10, 'new/repo'), record(20, 'NEW/REPO')])
  const groups = await duplicatePackages(Package)
  expect(groups.map(group => group.packages.map(pkg => pkg.id))).toEqual([[2, 3], [1, 2]])
})

test('ignores missing identities, singletons, and shared Swift package names', async () => {
  await Package.bulkCreate([
    record(null, undefined), record(null, undefined), record(null, ''), record(null, '  '),
    record(10, 'one/repo', { description: { name: 'Shared' } }),
    record(20, 'two/repo', { description: { name: 'Shared' } })
  ])
  const { res, next } = await page()
  expect(next).not.toHaveBeenCalled()
  expect(res.render).toHaveBeenCalledWith('mod-duplicates', {
    title: 'Duplicate Swift Packages', groups: [], tab: 'duplicates', term: '', tabPath: '/mod/duplicates'
  })
  const html = await ejs.renderFile('views/mod-duplicates.ejs', res.render.mock.calls[0][1])
  expect(html).toContain('No duplicate packages found.')
  expect(html).toContain('href="/mod"')
  expect(html).not.toContain('<table')
})

test('renders private and excluded records with escaped diagnostics and timestamps', async () => {
  await Package.bulkCreate([
    record(10, 'airovo/rva', { processing: true }),
    record(null, 'airovo/rva'),
    record(20, 'secret/repo', { info: { full_name: 'secret/repo', private: true }, error: '<script>alert("error")</script>' }),
    record(20, undefined)
  ])
  const { res } = await page()
  const groups = res.render.mock.calls[0][1].groups
  expect(groups.map(group => group.packages.map(pkg => pkg.id))).toEqual([[1, 2], [3, 4]])
  const html = await ejs.renderFile('views/mod-duplicates.ejs', res.render.mock.calls[0][1])
  expect(html).toContain('2 duplicate groups found.')
  expect(html).toContain('href="/airovo/rva"')
  expect(html).toContain('>Private</span>')
  expect(html).not.toContain('href="/secret/repo"')
  expect(html).toContain('Processing')
  expect(html).toContain('Failed')
  expect(html).toContain('Processed')
  expect(html).toContain('Unknown repository')
  expect(html).toContain('&lt;script&gt;')
  expect(html).not.toContain('<script>')
  expect(html).toContain(groups[0].packages[0].createdAt.toISOString())
  expect(html).toContain(groups[0].packages[0].updatedAt.toISOString())
  expect(groups[0].packages[0].readme).toBeUndefined()
  expect(groups[0].packages[0].description).toBeUndefined()
})

test('duplicate searches retain a whole group when only one member matches', async () => {
  await Package.bulkCreate([
    record(10, 'owner/old', { error: 'Docker unavailable' }),
    record(10, 'owner/new'),
    record(20, 'other/old'), record(20, 'other/new'),
    record(30, 'single/repo', { error: 'Docker unavailable' })
  ])
  const term = 'error:"Docker unavailable"'
  const { res } = await page({ isMod: true }, term)
  const data = res.render.mock.calls[0][1]
  expect(data.groups.map(group => group.packages.map(pkg => pkg.id))).toEqual([[1, 2]])
  const html = await ejs.renderFile('views/mod-duplicates.ejs', data)
  expect(html).toContain('owner/old')
  expect(html).toContain('owner/new')
  expect(html).not.toContain('other/old')
  expect(html).not.toContain('single/repo')
  expect(html).toContain('1 duplicate group found.')
  expect(html).toContain('aria-current="page">Duplicates</a>')
  expect(html).toContain('form action="/mod/duplicates" method="GET"')
  expect(html).toContain('href="/mod/duplicates">Clear</a>')
  for (const path of ['/mod', '/mod/processing', '/mod/duplicates']) {
    expect(html).toContain('href="' + path + '?term=' + encodeURIComponent(term) + '"')
  }
})

test('duplicate searches use advanced metadata filters and an escaped text query', async () => {
  await Package.bulkCreate([
    record(10, 'owner/one', { topics: ['swiftui'], info: { full_name: 'owner/one', private: true, stargazers_count: 1000 } }),
    record(10, 'owner/two'),
    record(20, 'other/one', { topics: ['swiftui'] }), record(20, 'other/two')
  ])
  const { res } = await page({ isMod: true }, 'private:true topic:swiftui stars:>500')
  expect(res.render.mock.calls[0][1].groups.map(group => group.packages.map(pkg => pkg.id))).toEqual([[1, 2]])
  const empty = await page({ isMod: true }, '<script>alert("x")</script>')
  const data = empty.res.render.mock.calls[0][1]
  expect(data.groups).toEqual([])
  const html = await ejs.renderFile('views/mod-duplicates.ejs', data)
  expect(html).toContain('No duplicate packages match your search.')
  expect(html).toContain('&lt;script&gt;')
  expect(html).not.toContain('<script>')
})

test('invalid duplicate searches return 400 while preserving the tabs and search form', async () => {
  const query = jest.spyOn(sequelize, 'query')
  try {
    const { res, next } = await page({ isMod: true }, 'processing:typo')
    expect(res.status).toHaveBeenCalledWith(400)
    expect(query).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
    const html = await ejs.renderFile('views/mod-duplicates.ejs', res.render.mock.calls[0][1])
    expect(html).toContain('role="alert"')
    expect(html).toContain('aria-current="page">Duplicates</a>')
    expect(html).toContain('name="term" value="processing:typo"')
    expect(html).not.toContain('No duplicate packages found.')
  } finally {
    query.mockRestore()
  }
})

test.each([null, {}, { isMod: false }, { isAdmin: true }])('denies duplicate listings to non-moderators: %j', async user => {
  const query = jest.spyOn(sequelize, 'query')
  try {
    const { res, next } = await page(user)
    expect(res.redirect).toHaveBeenCalledWith('/')
    expect(res.render).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
  } finally {
    query.mockRestore()
  }
})

test('forwards database errors to the application error handler', async () => {
  const error = new Error('Database unavailable')
  const query = jest.spyOn(sequelize, 'query').mockRejectedValueOnce(error)
  try {
    const { res, next } = await page()
    expect(res.render).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith(error)
  } finally {
    query.mockRestore()
  }
})
