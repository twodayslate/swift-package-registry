jest.mock('../lib/process', () => ({
  parsePackageRequest: jest.fn().mockResolvedValue(undefined)
}))

jest.mock('async', () => ({
  queue: jest.fn(() => ({ push: jest.fn(), error: jest.fn(), drain: jest.fn(), length: jest.fn() }))
}))

const async = require('async')
const { parsePackageRequest } = require('../lib/process')
const registerAdd = require('../lib/add')
const registerPackage = require('../lib/package')
const addQueue = async.queue.mock.results[0].value

let nextPackageId = 1

function buildRoute (register, method, path, { isPrivate = false, created = true, fullName = 'owner/repo' } = {}) {
  const repository = {
    id: 123,
    name: 'repo',
    full_name: fullName,
    owner: { login: 'owner' },
    private: isPrivate
  }
  const storedPackage = {
    id: nextPackageId++,
    set (key, value) { this[key] = value },
    info: created ? repository : { full_name: 'owner/repo' },
    save: jest.fn()
  }
  const Package = {
    update: jest.fn().mockResolvedValue([1]),
    findOne: jest.fn(),
    findOrCreate: jest.fn().mockResolvedValue([storedPackage, created])
  }
  storedPackage.constructor = Package
  const router = { db: { Package }, get: jest.fn(), post: jest.fn() }
  register(router)

  const handler = router[method].mock.calls.find(([route]) => route === path)[1]
  const req = {
    body: { url: 'https://github.com/owner/repo' },
    params: { owner: 'owner', repo: 'repo' },
    flash: jest.fn(),
    octokitWithPersonalAccessToken: {
      repos: {
        get: jest.fn().mockResolvedValue({ status: 200, headers: {}, data: repository })
      }
    }
  }
  const res = { status: jest.fn(), render: jest.fn(), redirect: jest.fn() }

  return { handler, req, res, Package, repository, storedPackage }
}

beforeEach(() => {
  jest.clearAllMocks()
})

test('POST /add rejects a private repository before storing or queueing it', async () => {
  const { handler, req, res, Package, storedPackage } = buildRoute(registerAdd, 'post', '/add', { isPrivate: true })

  await handler(req, res)

  expect(req.octokitWithPersonalAccessToken.repos.get).toHaveBeenCalledWith({ owner: 'owner', repo: 'repo' })
  expect(req.flash).toHaveBeenCalledWith('error', 'Invalid GitHub URL')
  expect(res.redirect).toHaveBeenCalledWith('/add')
  expect(Package.findOrCreate).not.toHaveBeenCalled()
  expect(storedPackage.save).not.toHaveBeenCalled()
  expect(addQueue.push).not.toHaveBeenCalled()
  expect(parsePackageRequest).not.toHaveBeenCalled()
})

test.each([true, false])('POST /add stores and queues a public repository (created: %s)', async (created) => {
  const { handler, req, res, Package, repository, storedPackage } = buildRoute(registerAdd, 'post', '/add', { created })

  await handler(req, res)

  expect(Package.findOrCreate).toHaveBeenCalledWith({
    where: { github_id: repository.id },
    defaults: { github_id: repository.id, info: repository, repository_etag: null }
  })
  expect(Package.update).toHaveBeenCalledTimes(created ? 0 : 1)
  expect(storedPackage.info).toBe(repository)
  expect(addQueue.push).toHaveBeenCalledWith({ req, package: storedPackage })
  expect(res.redirect).toHaveBeenCalledWith('owner/repo')
  expect(req.flash).not.toHaveBeenCalled()
})

test.each(['owner/repo', 'owner/renamed'])('GET /:owner/:repo hides private repository %s before redirecting, storing or processing it', async (fullName) => {
  const { handler, req, res, Package, storedPackage } = buildRoute(registerPackage, 'get', '/:owner/:repo', { isPrivate: true, fullName })

  await handler(req, res)

  expect(res.status).toHaveBeenCalledWith(404)
  expect(req.flash).toHaveBeenCalledWith('warning', 'This is not a GitHub repository!')
  expect(res.render).toHaveBeenCalledWith('404')
  expect(res.redirect).not.toHaveBeenCalled()
  expect(Package.findOrCreate).not.toHaveBeenCalled()
  expect(storedPackage.save).not.toHaveBeenCalled()
  expect(addQueue.push).not.toHaveBeenCalled()
  expect(parsePackageRequest).not.toHaveBeenCalled()
})

test.each([true, false])('GET /:owner/:repo stores and renders a public repository (created: %s)', async (created) => {
  const { handler, req, res, Package, repository, storedPackage } = buildRoute(registerPackage, 'get', '/:owner/:repo', { created })

  await handler(req, res)

  expect(Package.findOrCreate).toHaveBeenCalledWith({
    where: { github_id: repository.id },
    defaults: { github_id: repository.id, info: repository, repository_etag: null }
  })
  expect(addQueue.push).toHaveBeenCalledTimes(created ? 1 : 0)
  if (created) {
    expect(addQueue.push).toHaveBeenCalledWith({ req, package: storedPackage })
  }
  expect(parsePackageRequest).not.toHaveBeenCalled()
  expect(Package.update).toHaveBeenCalledTimes(created ? 0 : 1)
  expect(storedPackage.info).toBe(repository)
  expect(res.render).toHaveBeenCalledWith('package', { repository, package: storedPackage, title: 'repo', version: undefined })
  expect(req.flash).not.toHaveBeenCalled()
})

test('GET /:owner/:repo still redirects a renamed public repository', async () => {
  const { handler, req, res, Package } = buildRoute(registerPackage, 'get', '/:owner/:repo', { fullName: 'owner/renamed' })

  await handler(req, res)

  expect(res.redirect).toHaveBeenCalledWith('/owner/renamed')
  expect(res.render).not.toHaveBeenCalled()
  expect(Package.findOrCreate).not.toHaveBeenCalled()
  expect(addQueue.push).not.toHaveBeenCalled()
  expect(parsePackageRequest).not.toHaveBeenCalled()
})
