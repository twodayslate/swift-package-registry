jest.mock('../lib/process', () => ({ parsePackageRequest: jest.fn().mockResolvedValue() }))
jest.mock('../lib/add-queue', () => ({ enqueue: jest.fn() }))

const Sequelize = require('sequelize')
const nock = require('nock')
const { Octokit } = require('@octokit/rest')
const { enqueue } = require('../lib/add-queue')
const { parsePackageRequest } = require('../lib/process')
const { getRepository } = require('../lib/repository-cache')
const { markExistingPrivate, savePublicMetadata } = require('../lib/package-visibility')

const sequelize = new Sequelize(process.env.POSTGRESQL_SERVER || 'postgres://localhost:5432/spr', {
  logging: false,
  define: { tableName: 'cache_test_' + process.pid + '_' + Date.now() }
})
const Package = require('../models/package')(sequelize, Sequelize.DataTypes)
const router = { db: { Package }, get: jest.fn(), post: jest.fn() }
require('../lib/package')(router)
require('../lib/add')(router)
const page = router.get.mock.calls.find(([path]) => path === '/:owner/:repo')[1]
const add = router.post.mock.calls.find(([path]) => path === '/add')[1]

const info = { id: 42, full_name: 'owner/repo', name: 'repo', owner: { login: 'owner' }, private: false }
const etag = 'W/"version-one"'
const nextEtag = 'W/"version-two"'

beforeAll(async () => { await Package.sync() })
beforeEach(async () => {
  jest.clearAllMocks()
  await Package.truncate()
})
afterEach(() => { nock.cleanAll() })
afterAll(async () => {
  await Package.drop()
  await sequelize.close()
})

function request (get) {
  return {
    params: { owner: 'owner', repo: 'repo' },
    body: { url: 'https://github.com/owner/repo' },
    octokitWithPersonalAccessToken: { repos: { get } },
    flash: jest.fn()
  }
}

function response () {
  return { status: jest.fn().mockReturnThis(), render: jest.fn(), redirect: jest.fn() }
}

function cachedPackage (fields = {}) {
  return Package.create({
    github_id: info.id,
    info,
    repository_etag: etag,
    processed_etag: etag,
    processing: false,
    dump: { name: 'Library' },
    ...fields
  })
}

function notModified () {
  return jest.fn().mockRejectedValue(Object.assign(new Error('Not modified'), { status: 304 }))
}

test('Octokit 304 responses reuse stored metadata and parser output on a package page', async () => {
  const pkg = await cachedPackage()
  const api = nock('https://api.github.com', { reqheaders: { 'if-none-match': etag } })
    .get('/repos/owner/repo').reply(304)
  const req = request()
  req.octokitWithPersonalAccessToken = new Octokit({ request: { fetch: require('node-fetch') } })
  const res = response()
  await page(req, res)
  expect(api.isDone()).toBe(true)
  const [view, data] = res.render.mock.calls[0]
  expect(view).toBe('package')
  expect(data.repository).toEqual(info)
  expect(data.package.dump).toEqual({ name: 'Library' })
  expect(parsePackageRequest).not.toHaveBeenCalled()
  expect((await pkg.reload()).updatedAt).toEqual(pkg.createdAt)
})

test('conditional lookup is case-insensitive and retains canonical redirects', async () => {
  await cachedPackage({ info: { ...info, full_name: 'Owner/Repo' } })
  const get = notModified()
  const res = response()
  await page(request(get), res)
  expect(get).toHaveBeenCalledWith({ owner: 'owner', repo: 'repo', headers: { 'if-none-match': etag } })
  expect(res.redirect).toHaveBeenCalledWith('/Owner/Repo')
})

test.each([page, add])('%p refreshes metadata and its validator together on a changed response', async handler => {
  const pkg = await cachedPackage()
  const updated = { ...info, description: 'Updated repository' }
  const get = jest.fn().mockResolvedValue({ status: 200, data: updated, headers: { etag: nextEtag } })
  await handler(request(get), response())
  await pkg.reload()
  expect(pkg.info).toEqual(updated)
  expect(pkg.repository_etag).toBe(nextEtag)
  expect(pkg.processed_etag).toBe(etag)
  expect(enqueue).toHaveBeenCalledTimes(handler === add ? 1 : 0)
})

test.each([page, add])('%p stores validators on first lookup and starts processing', async handler => {
  const get = jest.fn().mockResolvedValue({ status: 200, data: info, headers: { etag } })
  await handler(request(get), response())
  expect(get).toHaveBeenCalledWith({ owner: 'owner', repo: 'repo' })
  const pkg = await Package.findOne()
  expect(pkg.repository_etag).toBe(etag)
  expect(pkg.processed_etag).toBeNull()
  expect(handler === add ? enqueue : parsePackageRequest).toHaveBeenCalledTimes(1)
})

test.each([undefined, { status: 304 }])('unchanged successful submissions redirect without queueing (%j)', async result => {
  await cachedPackage()
  const get = result ? jest.fn().mockResolvedValue(result) : notModified()
  const res = response()
  await add(request(get), res)
  expect(get).toHaveBeenCalledWith({ owner: 'owner', repo: 'repo', headers: { 'if-none-match': etag } })
  expect(enqueue).not.toHaveBeenCalled()
  expect(res.redirect).toHaveBeenCalledWith('owner/repo')
})

test.each([
  { processed_etag: null },
  { processed_etag: '"older-version"' },
  { error: 'Docker unavailable' },
  { processing: true }
])('unchanged submissions can still process incomplete or failed jobs: %j', async fields => {
  await cachedPackage(fields)
  await add(request(notModified()), response())
  expect(enqueue).toHaveBeenCalledTimes(1)
})

test('a page refresh does not incorrectly mark a changed package as processed', async () => {
  await cachedPackage()
  await page(request(jest.fn().mockResolvedValue({ data: info, headers: { etag: nextEtag } })), response())
  await add(request(notModified()), response())
  expect(enqueue).toHaveBeenCalledTimes(1)
})

test('legacy rows and responses without ETags use unconditional requests and remain retryable', async () => {
  const pkg = await cachedPackage({ repository_etag: null })
  const get = jest.fn().mockResolvedValue({ data: info, headers: {} })
  await add(request(get), response())
  expect(get).toHaveBeenCalledWith({ owner: 'owner', repo: 'repo' })
  expect(enqueue).toHaveBeenCalledTimes(1)
  expect((await pkg.reload()).repository_etag).toBeNull()
})

test('webhook metadata invalidates the old validator', async () => {
  const pkg = await cachedPackage()
  await savePublicMetadata(pkg, { ...info, description: 'Webhook update' })
  expect((await pkg.reload()).repository_etag).toBeNull()
  const get = jest.fn().mockResolvedValue({ data: info, headers: { etag: nextEtag } })
  await add(request(get), response())
  expect(get).toHaveBeenCalledWith({ owner: 'owner', repo: 'repo' })
  expect(enqueue).toHaveBeenCalledTimes(1)
})

test.each([page, add])('%p rechecks privacy after a conditional request', async handler => {
  const pkg = await cachedPackage()
  const get = jest.fn(async () => {
    await markExistingPrivate(Package, info)
    throw Object.assign(new Error('Not modified'), { status: 304 })
  })
  const res = response()
  await handler(request(get), res)
  expect((await pkg.reload()).info.private).toBe(true)
  expect(enqueue).not.toHaveBeenCalled()
  expect(parsePackageRequest).not.toHaveBeenCalled()
  expect(res.render).not.toHaveBeenCalledWith('package', expect.anything())
})

test('a known private record never sends its old public validator', async () => {
  await cachedPackage({ info: { ...info, private: true } })
  const get = jest.fn().mockResolvedValue({ data: { ...info, private: true } })
  await page(request(get), response())
  expect(get).toHaveBeenCalledWith({ owner: 'owner', repo: 'repo' })
})

test.each(['delete', 'metadata'])('a concurrent %s change invalidates the in-flight cache response', async change => {
  const pkg = await cachedPackage()
  const get = jest.fn().mockImplementationOnce(async () => {
    if (change === 'delete') await pkg.destroy()
    else await savePublicMetadata(pkg, { ...info, description: 'Webhook update' })
    return { status: 304 }
  }).mockResolvedValueOnce({ data: info, headers: { etag: nextEtag } })
  const result = await getRepository({ repos: { get } }, 'owner', 'repo', pkg)
  expect(get).toHaveBeenLastCalledWith({ owner: 'owner', repo: 'repo' })
  expect(result.data).toEqual(info)
  expect(result.headers.etag).toBe(nextEtag)
})

test.each([404, 403, 500])('GitHub %s errors never serve cached public metadata', async status => {
  await cachedPackage()
  const get = jest.fn().mockRejectedValue(Object.assign(new Error('GitHub failure'), { status }))
  const res = response()
  await page(request(get), res)
  expect(res.status).toHaveBeenCalledWith(status === 404 ? 404 : 500)
  expect(res.render).toHaveBeenCalledWith(status === 404 ? '404' : '500')
})
