jest.mock('../lib/process', () => ({ parsePackageRequest: jest.fn() }))

const Sequelize = require('sequelize')
const ejs = require('ejs')
const { parsePackageRequest } = require('../lib/process')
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
  const res = { redirect: jest.fn(), sendStatus: jest.fn(), render: jest.fn() }
  return { req, res }
}

test('advanced search includes errors and keeps the processing list visible', async () => {
  const { req, res } = request('error:"docker_100%" processing:false')
  await get(req, res)
  const data = res.render.mock.calls[0][1]
  expect(data.processing_packages).toHaveLength(2)
  expect(data.all_packages).toHaveLength(4)
  expect(data.all_packages.filter(data.canRetry)).toHaveLength(2)
  const html = await ejs.renderFile('views/mod.ejs', data)
  expect(html).toContain('Process Selected')
  expect(html).toContain('Select All')
  expect(html).toContain('a/other')
  expect(html).not.toContain('a/wildcard')
})

test('only selected, eligible search matches are queued once', async () => {
  const term = 'error:' + filter
  const { req, res } = request(term, '1,1,3,4,5,7,8')
  await post(req, res)
  await new Promise(resolve => setImmediate(resolve))
  expect(parsePackageRequest.mock.calls.map(([, pkg]) => pkg.info.full_name)).toEqual(['a/one'])
  expect(req.flash).toHaveBeenCalledWith('mod', 'Queued 1 package for processing.')
  expect(res.redirect).toHaveBeenCalledWith('/mod?term=' + encodeURIComponent(term))
})

test('without a query moderators can select from all packages', async () => {
  const { req, res } = request('', '1,2,4')
  await get(req, res)
  expect(res.render.mock.calls[0][1].all_packages).toHaveLength(8)
  await post(req, res)
  expect(req.flash).toHaveBeenCalledWith('mod', 'Queued 3 packages for processing.')
  expect(res.redirect).toHaveBeenCalledWith('/mod')
})

test('no selection controls for empty search results', async () => {
  const { req, res } = request('no matches')
  await get(req, res)
  const data = res.render.mock.calls[0][1]
  expect(data.all_packages).toHaveLength(0)
  expect(await ejs.renderFile('views/mod.ejs', data)).not.toContain('/mod/process')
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
