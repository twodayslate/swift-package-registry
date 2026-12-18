jest.mock('../lib/process', () => ({ parsePackageRequest: jest.fn() }))

const Sequelize = require('sequelize')
const ejs = require('ejs')
const { parsePackageRequest } = require('../lib/process')
// Keep a second job waiting while the first is blocked in the deletion test.
process.env.PROCESS_QUEUE_SIZE = '1'
const { whenIdle, isQueued } = require('../lib/add-queue')
const { skippedError } = require('../lib/package-visibility')
const { searchWhere } = require('../lib/search')
const registerMod = require('../lib/mod')

const sequelize = new Sequelize(process.env.POSTGRESQL_SERVER || 'postgres://localhost:5432/spr', {
  logging: false,
  define: { tableName: 'mod_test_' + process.pid + '_' + Date.now() }
})
const Package = require('../models/package')(sequelize, Sequelize.DataTypes)
const router = { db: { sequelize, Sequelize, Package }, get: jest.fn(), post: jest.fn() }
registerMod(router)
const get = router.get.mock.calls[0][1]
const post = router.post.mock.calls[0][1]
const filter = 'docker_100%'

beforeAll(async () => {
  await Package.sync()
})

beforeEach(async () => {
  await Package.truncate({ restartIdentity: true })
  await Package.bulkCreate([
    ['a/one', 'connect DOCKER_100% failed'],
    ['a/two', filter],
    ['a/wildcard', 'dockerX1000'],
    ['a/success', null],
    ['a/busy', filter, true],
    ['a/other', 'different', true],
    ['airovo/rva', filter],
    ['a/private', filter, false, true]
  ].map(([name, error, processing = false, hidden = false]) => ({
    info: { full_name: name, private: hidden }, error, processing
  })))
})

afterAll(async () => {
  await whenIdle()
  await Package.drop()
  await sequelize.close()
})

function request (term, ids) {
  const req = {
    user: { isMod: true },
    session: { modToken: 'secret' },
    query: { term },
    body: { term, ids, token: 'secret' },
    flash: jest.fn()
  }
  const res = { status: jest.fn(), redirect: jest.fn(), sendStatus: jest.fn(), render: jest.fn() }
  return { req, res }
}

test('advanced search in All includes errors without a separate processing list', async () => {
  const { req, res } = request('error:"docker_100%" processing:false')
  await get(req, res)
  const data = res.render.mock.calls[0][1]
  expect(data.packages).toHaveLength(4)
  expect(data.packages.filter(data.canRetry)).toHaveLength(2)
  const html = await ejs.renderFile('views/mod.ejs', data)
  expect(html).toContain('Process Selected')
  expect(html).toContain('Select All')
  expect(html).toContain('href="/mod/duplicates?term=' + encodeURIComponent('error:"docker_100%" processing:false') + '"')
  expect(html).not.toContain('a/other')
  expect(html).not.toContain('Processing Swift Packages')
  expect(html).not.toContain('a/wildcard')
})

test('only selected, eligible search matches are queued once', async () => {
  const term = 'error:' + filter
  const { req, res } = request(term, '1,1,3,4,5,7,8')
  await post(req, res)
  await whenIdle()
  expect(parsePackageRequest.mock.calls.map(([, pkg]) => pkg.info.full_name)).toEqual(['a/one'])
  expect(req.flash).toHaveBeenCalledWith('mod', 'Queued 1 package for processing.')
  expect(res.redirect).toHaveBeenCalledWith('/mod?term=' + encodeURIComponent(term))
})

test('without a query moderators can select from all packages', async () => {
  const { req, res } = request('', '1,2,4')
  await get(req, res)
  expect(res.render.mock.calls[0][1].packages).toHaveLength(8)
  await post(req, res)
  await whenIdle()
  expect(req.flash).toHaveBeenCalledWith('mod', 'Queued 3 packages for processing.')
  expect(res.redirect).toHaveBeenCalledWith('/mod')
})

const processing = router.get.mock.calls.find(([path]) => path === '/mod/processing')[1]

test('Processing searches only processing records and retains the search in every tab link', async () => {
  const term = 'error:"docker_100%"'
  const { req, res } = request(term)
  await processing(req, res)
  const data = res.render.mock.calls[0][1]
  expect(data.packages.map(pkg => pkg.id)).toEqual([5])
  expect(data.tab).toBe('processing')
  const html = await ejs.renderFile('views/mod.ejs', data)
  for (const path of ['/mod', '/mod/processing', '/mod/duplicates']) {
    expect(html).toContain('href="' + path + '?term=' + encodeURIComponent(term) + '"')
  }
  expect(html).toContain('aria-current="page">Processing</a>')
  expect(html).toContain('form action="/mod/processing" method="GET"')
  expect(html).toContain('href="/mod/processing">Clear</a>')
  expect(html).toContain('name="tab" value="processing"')
  expect(html).not.toContain('a/other')
})

test('Processing cannot include completed records through an explicit or OR search filter', async () => {
  for (const [term, expected] of [['processing:false', []], ['processing:false OR error:different', [6]]]) {
    const { req, res } = request(term)
    await processing(req, res)
    expect(res.render.mock.calls[0][1].packages.map(pkg => pkg.id)).toEqual(expected)
  }
})

test('Processing requires moderator access and reports invalid searches with the tab intact', async () => {
  const { req, res } = request('processing:typo')
  await processing(req, res)
  expect(res.status).toHaveBeenCalledWith(400)
  const html = await ejs.renderFile('views/mod.ejs', res.render.mock.calls[0][1])
  expect(html).toContain('role="alert"')
  expect(html).toContain('aria-current="page">Processing</a>')
  expect(html).not.toContain('id="bulk-actions"')
  req.user.isMod = false
  res.render.mockClear()
  await processing(req, res)
  expect(res.redirect).toHaveBeenCalledWith('/')
  expect(res.render).not.toHaveBeenCalled()
})

test('no selection controls for empty search results', async () => {
  const { req, res } = request('no matches')
  await get(req, res)
  const data = res.render.mock.calls[0][1]
  expect(data.packages).toHaveLength(0)
  expect(await ejs.renderFile('views/mod.ejs', data)).not.toContain('id="bulk-actions"')
})

test.each([undefined, '', '1,', '1,-2', '2147483648', { id: 1 }])('rejects invalid selection %j', async ids => {
  const { req, res } = request('error:yes', ids)
  await post(req, res)
  expect(res.sendStatus).toHaveBeenCalledWith(400)
  expect(req.flash).not.toHaveBeenCalled()
})

test('bulk processing requires a moderator and a valid session token', async () => {
  const { req, res } = request('error:yes', '1')
  delete req.body.token
  await post(req, res)
  expect(res.sendStatus).toHaveBeenCalledWith(403)
  req.user.isMod = false
  await post(req, res)
  await get(req, res)
  expect(res.redirect).toHaveBeenCalledTimes(2)
  expect(res.render).not.toHaveBeenCalled()
})

const deleteSelected = router.post.mock.calls.find(([path]) => path === '/mod/delete')[1]

test('bulk actions honor the Processing tab, search, and return location', async () => {
  parsePackageRequest.mockClear()
  const term = 'error:"docker_100%"'
  const { req, res } = request(term, '1,5,6')
  req.user.isAdmin = true
  req.body.tab = 'processing'
  await post(req, res)
  await whenIdle()
  expect(parsePackageRequest).not.toHaveBeenCalled()
  expect(req.flash).toHaveBeenCalledWith('mod', 'Queued 0 packages for processing.')
  await deleteSelected(req, res)
  expect(req.flash).toHaveBeenCalledWith('mod', 'Deleted 1 package.')
  expect(res.redirect.mock.calls).toEqual([
    ['/mod/processing?term=' + encodeURIComponent(term)],
    ['/mod/processing?term=' + encodeURIComponent(term)]
  ])
  expect((await Package.findAll({ order: [['id', 'ASC']] })).map(pkg => pkg.id)).toEqual([1, 2, 3, 4, 6, 7, 8])
})

test.each(['duplicates', 'unknown', ['processing']])('bulk actions reject unsupported tab %j', async tab => {
  const { req, res } = request('', '1')
  req.user.isAdmin = true
  req.body.tab = tab
  await post(req, res)
  await deleteSelected(req, res)
  expect(res.sendStatus.mock.calls).toEqual([[400], [400]])
  expect(await Package.count()).toBe(8)
  expect(req.flash).not.toHaveBeenCalled()
})

test('only admins see and can submit bulk deletion', async () => {
  const { req, res } = request('', '1')
  await get(req, res)
  const data = res.render.mock.calls[0][1]
  expect(await ejs.renderFile('views/mod.ejs', { ...data, user: req.user })).not.toContain('Delete Selected')
  await deleteSelected(req, res)
  expect(res.sendStatus).toHaveBeenCalledWith(403)
  req.user.isAdmin = true
  expect(await ejs.renderFile('views/mod.ejs', { ...data, user: req.user })).toContain('Delete Selected')
  res.sendStatus.mockClear()
  delete req.body.token
  await deleteSelected(req, res)
  expect(res.sendStatus).toHaveBeenCalledWith(403)
  expect(await Package.count()).toBe(8)
})

test('bulk delete rejects an empty selection', async () => {
  const { req, res } = request('', '')
  req.user.isAdmin = true
  await deleteSelected(req, res)
  expect(res.sendStatus).toHaveBeenCalledWith(400)
  expect(await Package.count()).toBe(8)
})

test('bulk delete removes only selected search matches and keeps the query', async () => {
  const term = 'error:' + filter
  const { req, res } = request(term, '1,1,3,7')
  req.user.isAdmin = true
  await deleteSelected(req, res)
  expect(res.redirect).toHaveBeenCalledWith('/mod?term=' + encodeURIComponent(term))
  expect(req.flash).toHaveBeenCalledWith('mod', 'Deleted 2 packages.')
  const remaining = await Package.findAll({ order: [['id', 'ASC']] })
  expect(remaining.map(pkg => pkg.id)).toEqual([2, 3, 4, 5, 6, 8])
})

test('negated text keeps missing descriptions and excludes actual matches', async () => {
  const rows = await Package.bulkCreate([null, { name: 'stable' }, { name: 'beta' }].map((description, index) => ({
    info: { full_name: 'networking/repo' + index },
    topics: ['swiftui'],
    processing: false,
    description
  })))
  const { req, res } = request('networking topic:swiftui -beta')
  await get(req, res)
  const matches = res.render.mock.calls[0][1].packages
  expect(matches.map(pkg => pkg.id).sort()).toEqual(rows.slice(0, 2).map(pkg => pkg.id).sort())
  req.user.isAdmin = true
  req.body.ids = rows.map(pkg => pkg.id).join(',')
  await deleteSelected(req, res)
  expect(req.flash).toHaveBeenCalledWith('mod', 'Deleted 2 packages.')
  expect(await Package.findByPk(rows[2].id)).not.toBeNull()
})

test('skipped records are visible to moderators only and cannot be retried in bulk', async () => {
  const pkg = await Package.create({ info: { full_name: 'sample/skipped' }, processing: false, error: skippedError })
  const term = 'error:yes sample/skipped'
  const { req, res } = request(term)
  await get(req, res)
  const data = res.render.mock.calls[0][1]
  expect(data.packages.map(row => row.id)).toEqual([pkg.id])
  expect(data.canRetry(data.packages[0])).toBe(false)
  expect(await Package.count({ where: searchWhere(router.db, term) })).toBe(0)
})

test('a queued package deleted before its turn never reaches the parser', async () => {
  const [first, second] = await Package.bulkCreate(['first', 'second'].map(name => ({
    info: { full_name: 'queue/' + name }, processing: false
  })))
  let release
  const blocked = new Promise(resolve => { release = resolve })
  let started
  const running = new Promise(resolve => { started = resolve })
  parsePackageRequest.mockClear().mockImplementationOnce(() => {
    started()
    return blocked
  })
  try {
    const firstRequest = request('', String(first.id))
    await post(firstRequest.req, firstRequest.res)
    await running
    const { req, res } = request('', String(second.id))
    await post(req, res)
    expect(isQueued(second)).toBe(true)
    req.user.isAdmin = true
    await deleteSelected(req, res)
    expect(await Package.findByPk(second.id)).toBeNull()
  } finally {
    release()
    await whenIdle()
  }
  expect(isQueued(second)).toBe(false)
  expect(parsePackageRequest).toHaveBeenCalledTimes(1)
})

test('private records retain diagnostics and stay visible only to moderators', async () => {
  const { markExistingPrivate } = require('../lib/package-visibility')
  const pkg = await Package.create({
    github_id: 901,
    info: { full_name: 'sample/formerly-public', private: false },
    processing: true,
    error: 'Docker unavailable'
  })
  const legacy = await Package.create({ info: { full_name: 'old/record', id: 903 } })
  await markExistingPrivate(Package, { id: 903, private: true })
  await legacy.reload()
  expect(legacy.info.private).toBe(true)
  await markExistingPrivate(Package, { id: 901, private: true, description: 'private details' })
  await markExistingPrivate(Package, { id: 902, private: true })
  expect(await Package.count()).toBe(10)
  await pkg.reload()
  expect(pkg.info).toEqual({ full_name: 'sample/formerly-public', private: true })
  expect(pkg.processing).toBe(false)
  expect(pkg.error).toBe('Docker unavailable')
  const { req, res } = request('private:true')
  await get(req, res)
  const data = res.render.mock.calls[0][1]
  expect(data.packages.map(row => row.id).sort((a, b) => a - b)).toEqual([8, pkg.id, legacy.id])
  expect(data.packages.filter(data.canRetry)).toHaveLength(0)
  const html = await ejs.renderFile('views/mod.ejs', data)
  expect(html).toContain('sample/formerly-public')
  expect(html).toContain('>Private</span>')
  expect(html).toContain('Docker unavailable')
  expect(html).not.toContain('href="/sample/formerly-public"')
  expect(html).not.toContain('private details')
})

test('public search and all.json omit private and excluded records regardless of errors', async () => {
  await Package.bulkCreate(['sample/secret', 'AIROVO/RVA'].map((name, index) => ({
    info: { full_name: name, private: index === 0 }, processing: false
  })))
  const visible = async term => (await Package.findAll({
    where: searchWhere(router.db, term), order: [['id', 'ASC']]
  })).map(row => row.id)
  expect(await visible('')).toEqual([4])
  expect(await visible('error:yes')).toEqual([1, 2, 3])
  let handler
  require('../lib/api/all')({
    db: router.db,
    responseCache: {
      send: async (req, res, { generate }) => {
        let body = ''
        for await (const chunk of generate()) body += chunk
        res.json(JSON.parse(body))
      }
    },
    get: (path, action) => { handler = action }
  })
  const rows = await new Promise(resolve => handler({}, { json: resolve }))
  expect(rows.map(row => row.id).sort()).toEqual([1, 2, 3, 4])
})

test.each(['-error:timeout', '-topic:swiftui', '-stars:>500', '-after:2024-01-01', '-processing:true'])('%s retains missing values', async term => {
  await Package.bulkCreate([
    { info: { full_name: 'sample/missing' }, processing: null },
    { info: { full_name: 'sample/matching', stargazers_count: 800, pushed_at: '2025-01-01' }, topics: ['swiftui'], error: 'timeout', processing: true }
  ])
  const { req, res } = request('sample/ ' + term)
  await get(req, res)
  expect(res.render.mock.calls[0][1].packages.map(pkg => pkg.info.full_name)).toEqual(['sample/missing'])
})

test.each([
  'private:treu', '-private:unknown', '(private:typo OR error:yes)', 'private:', 'processing:treu',
  'stars:>=500', '-stars:typo', '(stars:typo OR error:yes)', 'stars:', '-star:',
  'stargazers:""', 'stars:99999999999999999999', 'after:2024-99-99', '-before:typo',
  '(date:typo OR error:yes)', 'after:', '-date:', 'newer:', 'date:2025-01-01-2024-01-01',
  '-newer:typo', '-d:typo', 'indexed:', '-indexing:', 'topic:', '-tag:', 'topic:""',
  '-(private:true', '(error:yes))', ')private:true(', 'error:"unterminated',
  "error:'unterminated", '-()', '( )', '(OR error:yes)', 'error:yes OR', '""'
])('invalid filter %s cannot target either bulk action', async term => {
  parsePackageRequest.mockClear()
  const { req, res } = request(term, '1,2')
  req.user.isAdmin = true
  await get(req, res)
  expect(res.status).toHaveBeenCalledWith(400)
  const html = await ejs.renderFile('views/mod.ejs', res.render.mock.calls[0][1])
  expect(html).toContain('role="alert"')
  expect(html).not.toContain('id="bulk-actions"')
  await post(req, res)
  await deleteSelected(req, res)
  expect(res.sendStatus.mock.calls).toEqual([[400], [400]])
  await whenIdle()
  expect(parsePackageRequest).not.toHaveBeenCalled()
  expect(req.flash).not.toHaveBeenCalled()
  expect(await Package.count()).toBe(8)
})

test.each([
  ['stars:>500 after:2024-01-01', 'high'],
  ['star:>500 newer:2024-01-01', 'high'],
  ['-newer:2024-01-01', 'low'],
  ['date:2025-01-01', 'high'],
  ['-(stars:>500 OR after:2024-01-01)', 'low']
])('valid filter %s restricts search and bulk deletion', async (filter, expected) => {
  const rows = await Package.bulkCreate([
    { info: { full_name: 'validation/low', stargazers_count: 1, pushed_at: '2020-01-01' }, processing: false },
    { info: { full_name: 'validation/high', stargazers_count: 800, pushed_at: '2025-01-01' }, processing: false }
  ])
  const { req, res } = request('validation/ ' + filter, rows.map(row => row.id).join(','))
  req.user.isAdmin = true
  await get(req, res)
  expect(res.render.mock.calls[0][1].packages.map(row => row.info.full_name)).toEqual(['validation/' + expected])
  await deleteSelected(req, res)
  expect(req.flash).toHaveBeenCalledWith('mod', 'Deleted 1 package.')
  const remaining = await Package.findAll({ where: { id: rows.map(row => row.id) } })
  expect(remaining.map(row => row.info.full_name)).toEqual(['validation/' + (expected === 'high' ? 'low' : 'high')])
})

test.each([
  String.raw`-(private:true OR "missing \"quoted\" (name)")`,
  String.raw`-(private:true OR 'missing \'quoted\' (name)')`
])('quoted parentheses and escaped quotes in %s remain valid', async term => {
  const { req, res } = request(term)
  await get(req, res)
  expect(res.status).not.toHaveBeenCalled()
  expect(res.render.mock.calls[0][1].packages.map(row => row.id).sort()).toEqual([1, 2, 3, 4, 5, 6, 7])
})

test('negating a grouped privacy filter keeps only public matches', async () => {
  const { req, res } = request('-(private:true OR processing:true)')
  await get(req, res)
  expect(res.render.mock.calls[0][1].packages.map(row => row.id).sort()).toEqual([1, 2, 3, 4, 7])
})

const allIds = [1, 2, 3, 4, 5, 6, 7, 8, 9]
test.each([
  ['processing:any', allIds],
  ['indexed:any', allIds],
  ['-processing:any', []],
  ['-(processing:any)', []],
  ['-(-processing:any)', allIds],
  ['error:yes OR processing:any', allIds],
  ['processing:any OR error:yes', allIds],
  ['processing:any error:no', [4, 9]],
  ['private:true OR -processing:any', [8]],
  ['-(private:true OR processing:any)', []],
  ['-(private:true OR -processing:any)', [1, 2, 3, 4, 5, 6, 7, 9]]
])('%s preserves Boolean logic in search and both bulk actions', async (term, expectedIds) => {
  // Include NULL as well as true and false processing states.
  await Package.create({ info: { full_name: 'a/unknown' }, processing: null })
  parsePackageRequest.mockClear()
  const { req, res } = request(term, allIds.join(','))
  req.user.isAdmin = true
  await get(req, res)
  const matches = res.render.mock.calls[0][1].packages
  expect(matches.map(row => row.id).sort((a, b) => a - b)).toEqual(expectedIds)

  await post(req, res)
  await whenIdle()
  const retryable = expectedIds.filter(id => [1, 2, 3, 4, 9].includes(id))
  expect(parsePackageRequest.mock.calls.map(([, pkg]) => pkg.id).sort((a, b) => a - b)).toEqual(retryable)
  expect(req.flash).toHaveBeenCalledWith('mod', `Queued ${retryable.length} package${retryable.length === 1 ? '' : 's'} for processing.`)

  await deleteSelected(req, res)
  expect(req.flash).toHaveBeenCalledWith('mod', `Deleted ${expectedIds.length} package${expectedIds.length === 1 ? '' : 's'}.`)
  const remaining = await Package.findAll({ order: [['id', 'ASC']] })
  expect(remaining.map(row => row.id)).toEqual(allIds.filter(id => !expectedIds.includes(id)))
})

test.each([
  ['processing:any', [4, 9]],
  ['-processing:any', []],
  ['-(processing:any)', []],
  ['error:yes OR processing:any', [1, 2, 3, 4, 5, 6, 9]]
])('public search with %s preserves visibility and Boolean logic', async (term, expectedIds) => {
  await Package.create({ info: { full_name: 'a/unknown' }, processing: null })
  const matches = await Package.findAll({ where: searchWhere(router.db, term), order: [['id', 'ASC']] })
  expect(matches.map(row => row.id)).toEqual(expectedIds)
})
