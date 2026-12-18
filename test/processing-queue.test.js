jest.mock('../lib/initialize-database', () => jest.fn().mockResolvedValue({ backupTable: null }))
jest.mock('../models', () => ({
  Sequelize: require('sequelize'),
  sequelize: { authenticate: jest.fn() },
  Package: {
    findOne: jest.fn(),
    findOrCreate: jest.fn(),
    findAll: jest.fn(),
    findByPk: jest.fn(),
    update: jest.fn()
  }
}))
jest.mock('../lib/process', () => {
  const parsePackage = jest.fn()
  return { parsePackageRequest: parsePackage, parsePackageContext: parsePackage }
})

process.env.PROCESS_QUEUE_SIZE = '2'
const { whenIdle, isQueued } = require('../lib/add-queue')
const { parsePackageRequest } = require('../lib/process')
const db = require('../models')
const registerApp = require('..')

function deferred () {
  let complete
  const promise = new Promise(resolve => { complete = resolve })
  return { promise, resolve: complete }
}

test.each(['release', 'public', 'repository.created', 'installation', 'installation_repositories'])(
  '%s webhooks share the concurrency limit and deduplication with all website entry points',
  async event => {
    jest.clearAllMocks()
    const packages = ['manual', 'moderator', 'page', 'webhook'].map((name, index) => ({
      id: index + 1,
      github_id: index + 1,
      info: { id: index + 1, full_name: 'queue/' + name, name, private: false, default_branch: 'main' },
      processing: false,
      constructor: db.Package,
      set (key, value) { this[key] = value },
      save: jest.fn().mockResolvedValue()
    }))
    db.Package.findOne.mockResolvedValue(null)
    db.Package.findOrCreate.mockImplementation(async ({ where }) => [packages[where.github_id - 1], true])
    db.Package.findAll.mockResolvedValue([packages[1]])
    db.Package.findByPk.mockImplementation(async id => packages[id - 1])
    db.Package.update.mockResolvedValue([1])

    const log = Object.assign(jest.fn(), { info: jest.fn() })
    const app = { log, on: jest.fn() }
    await registerApp(app)
    const router = { db, get: jest.fn(), post: jest.fn() }
    require('../lib/add')(router)
    require('../lib/package')(router)
    require('../lib/mod')(router)
    const add = router.post.mock.calls.find(([path]) => path === '/add')[1]
    const page = router.get.mock.calls.find(([path]) => path === '/:owner/:repo')[1]
    const moderate = router.post.mock.calls.find(([path]) => path === '/mod/process')[1]
    const webhook = app.on.mock.calls.find(([events]) => Array.isArray(events) ? events.includes(event) : events === event)[1]
    const context = {
      payload: {
        action: 'created',
        repository: packages[3].info,
        repositories: [packages[3].info],
        repositories_added: [packages[3].info]
      },
      octokit: {
        rest: {
          repos: {
            getLatestRelease: jest.fn().mockResolvedValue({ data: null }),
            getContent: jest.fn().mockResolvedValue({ data: {} }),
            get: jest.fn().mockResolvedValue({ data: packages[3].info })
          }
        }
      }
    }
    const requests = packages.map(pkg => ({
      body: { url: 'https://github.com/' + pkg.info.full_name },
      params: { owner: 'queue', repo: pkg.info.name },
      flash: jest.fn(),
      octokitWithPersonalAccessToken: { repos: { get: jest.fn().mockResolvedValue({ data: pkg.info }) } }
    }))
    Object.assign(requests[1], { user: { isMod: true }, session: { modToken: 'secret' } })
    requests[1].body = { ids: '2', token: 'secret' }
    const res = { status: jest.fn(), render: jest.fn(), redirect: jest.fn(), sendStatus: jest.fn() }
    const next = jest.fn()

    const started = packages.map(deferred)
    const finish = packages.map(deferred)
    let running = 0
    let peak = 0
    parsePackageRequest.mockImplementation(async (source, pkg) => {
      running++
      peak = Math.max(peak, running)
      started[pkg.id - 1].resolve()
      await finish[pkg.id - 1].promise
      running--
    })
    try {
      await add(requests[0], res, next)
      await moderate(requests[1], res, next)
      expect(next).not.toHaveBeenCalled()
      await Promise.all([started[0].promise, started[1].promise])

      await page(requests[2], res)
      await webhook(context)
      // Repeated submissions must not add another job for waiting or running packages.
      await add(requests[0], res, next)
      await page(requests[2], res)
      await webhook(context)
      await new Promise(resolve => setImmediate(resolve))
      expect(next).not.toHaveBeenCalled()
      expect(res.status).not.toHaveBeenCalled()
      expect(res.sendStatus).not.toHaveBeenCalled()
      expect(parsePackageRequest.mock.calls.map(([, pkg]) => pkg.id)).toEqual([1, 2])
      expect(packages.every(isQueued)).toBe(true)

      finish[0].resolve()
      await started[2].promise
      expect(parsePackageRequest.mock.calls.map(([, pkg]) => pkg.id)).toEqual([1, 2, 3])
      expect(running).toBe(2)

      finish[1].resolve()
      await started[3].promise
      expect(parsePackageRequest.mock.calls.map(([, pkg]) => pkg.id)).toEqual([1, 2, 3, 4])
      expect(running).toBe(2)
    } finally {
      finish.forEach(job => job.resolve())
      await whenIdle()
    }
    expect(peak).toBe(2)
    expect(packages.some(isQueued)).toBe(false)
    expect(parsePackageRequest.mock.calls.map(([source]) => source)).toEqual([
      requests[0], requests[1], requests[2], context
    ])
  }
)
