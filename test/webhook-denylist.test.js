jest.mock('../lib/initialize-database', () => jest.fn().mockResolvedValue({ backupTable: null }))
jest.mock('../models', () => ({
  sequelize: { authenticate: jest.fn(), sync: jest.fn() },
  Package: { update: jest.fn().mockResolvedValue([0]), findOrCreate: jest.fn(), findOne: jest.fn() }
}))
jest.mock('../lib/add-queue', () => ({ enqueue: jest.fn() }))

const { Context, ProbotOctokit } = require('probot')
const registerApp = require('..')
const db = require('../models')
const { enqueue } = require('../lib/add-queue')

beforeEach(() => jest.clearAllMocks())

async function setup () {
  const app = { log: { info: jest.fn(), error: jest.fn() }, on: jest.fn() }
  await registerApp(app)
  const handler = app.on.mock.calls.find(([events]) => Array.isArray(events) && events.includes('release'))[1]
  const octokit = new ProbotOctokit({ auth: 'test' })
  const context = new Context({
    name: 'release',
    payload: { repository: { id: 1, full_name: 'AIROVO/RVA' } }
  }, octokit, app.log)
  const repos = context.octokit.rest.repos
  jest.spyOn(context.octokit, 'paginate').mockResolvedValue([])
  jest.spyOn(repos, 'getContent').mockResolvedValue({ data: {} })
  jest.spyOn(repos, 'get').mockResolvedValue({ data: null })
  return { app, handler, context }
}

test('webhook ingestion skips denied repositories before API or database calls', async () => {
  const { handler, context } = await setup()
  await handler(context)
  expect(context.octokit.paginate).not.toHaveBeenCalled()
  expect(db.Package.findOrCreate).not.toHaveBeenCalled()
  expect(enqueue).not.toHaveBeenCalled()
})

test('webhook ingestion checks the canonical repository name', async () => {
  const { handler, context } = await setup()
  context.payload.repository.full_name = 'old-owner/old-name'
  context.octokit.rest.repos.get.mockResolvedValue({ data: { full_name: 'airovo/rva' } })
  await handler(context)
  expect(db.Package.findOrCreate).not.toHaveBeenCalled()
  expect(enqueue).not.toHaveBeenCalled()
})

test('metadata updates skip denied repositories', async () => {
  const { app, context } = await setup()
  const handler = app.on.mock.calls.find(([events]) => Array.isArray(events) && events.includes('star'))[1]
  await handler(context)
  expect(context.octokit.rest.repos.get).not.toHaveBeenCalled()
  expect(db.Package.findOne).not.toHaveBeenCalled()
})

test('a private repository event marks an existing record without importing private details', async () => {
  const { app, context } = await setup()
  const handler = app.on.mock.calls.find(([events]) => Array.isArray(events) && events.includes('star'))[1]
  context.payload.repository = { id: 12, private: true, full_name: 'private/new-name' }
  await handler(context)
  expect(db.Package.update).toHaveBeenCalledTimes(1)
  const [changes, options] = db.Package.update.mock.calls[0]
  expect(changes.processing).toBe(false)
  expect(JSON.stringify(changes)).not.toContain('private/new-name')
  expect(options.where[require('sequelize').Op.or]).toContainEqual({ github_id: 12 })
  expect(context.octokit.rest.repos.get).not.toHaveBeenCalled()
  expect(db.Package.findOrCreate).not.toHaveBeenCalled()
})

test('private metadata returned during ingestion never creates a package', async () => {
  const { handler, context } = await setup()
  context.payload.repository.full_name = 'sample/repo'
  context.octokit.rest.repos.get.mockResolvedValue({ data: { id: 1, private: true, full_name: 'sample/repo' } })
  await handler(context)
  expect(db.Package.findOrCreate).not.toHaveBeenCalled()
  expect(enqueue).not.toHaveBeenCalled()
})

test('installation ingestion uses the locked Probot context and GitHub content API', async () => {
  const { app, context } = await setup()
  const handler = app.on.mock.calls.find(([event]) => event === 'installation')[1]
  const info = { id: 42, full_name: 'sample/library', private: false, default_branch: 'main' }
  context.payload = { action: 'created', repositories: [info] }
  context.octokit.rest.repos.get.mockResolvedValue({ data: info })
  const pkg = { id: 1, github_id: '42', info, constructor: db.Package, save: jest.fn(), set: jest.fn() }
  db.Package.findOrCreate.mockResolvedValueOnce([pkg, true])
  db.Package.update.mockResolvedValueOnce([1])
  await handler(context)
  expect(context.octokit.rest.repos.getContent).toHaveBeenCalledWith({
    owner: 'sample', repo: 'library', ref: 'main', path: 'Package.swift'
  })
  expect(enqueue).toHaveBeenCalledWith(context, pkg, { rerunIfRunning: true })
})

describe.each(['installation', 'installation_repositories'])('%s batches', event => {
  test.each(['releases', 'tags', 'metadata', 'database'])('continues importing later repositories after a %s failure', async stage => {
    const { app, context } = await setup()
    const handler = app.on.mock.calls.find(([name]) => name === event)[1]
    const repositories = ['first', 'second', 'third'].map((name, index) => ({
      id: index + 1, full_name: 'sample/' + name, private: false, default_branch: 'main'
    }))
    context.payload = event === 'installation'
      ? { action: 'created', repositories }
      : { repositories_added: repositories }
    const failure = Object.assign(new Error('Repository unavailable'), { status: 404 })
    context.octokit.paginate.mockImplementation(async (route, { repo }) => {
      if (repo === 'first' && route.endsWith('/' + stage)) throw failure
      return []
    })
    context.octokit.rest.repos.get.mockImplementation(async ({ repo }) => {
      if (repo === 'first' && stage === 'metadata') throw failure
      return { data: repositories.find(info => info.full_name === 'sample/' + repo) }
    })
    const packages = repositories.map(info => ({
      id: info.id, github_id: String(info.id), info, constructor: db.Package, save: jest.fn(), set: jest.fn()
    }))
    db.Package.findOrCreate.mockImplementation(async ({ where }) => {
      if (where.github_id === 1 && stage === 'database') throw failure
      return [packages.find(pkg => pkg.id === where.github_id), true]
    })
    db.Package.update.mockResolvedValue([1])

    await expect(handler(context)).resolves.toBeUndefined()

    expect(enqueue.mock.calls.map(([, pkg]) => pkg.info.full_name)).toEqual(['sample/second', 'sample/third'])
    expect(app.log.error).toHaveBeenCalledTimes(1)
    expect(app.log.error).toHaveBeenCalledWith({ err: failure, repository: 'sample/first' }, 'Failed to import repository')
    if (stage === 'releases' || stage === 'tags') {
      expect(context.octokit.rest.repos.getContent.mock.calls.map(([params]) => params.repo)).toEqual(['second', 'third'])
    }
  })
})

test.each([
  [[], ['v1.9.0', 'v1.10.0'], 'v1.10.0'],
  [[{ tag_name: '1.0.0' }], ['v1.10.0'], 'v1.10.0'],
  [[{ tag_name: '1.9.0' }, { tag_name: 'v2.0.0' }], ['1.10.0', 'v2.0.0'], 'v2.0.0'],
  [[{ tag_name: '1.1.0', prerelease: true }], ['1.0.0', '1.1.0'], '1.0.0'],
  [[], ['1.0.0', 'v1.2'], 'v1.2'],
  [[], ['1.0.0', '9.0.0@swift-6'], '1.0.0'],
  [[{ tag_name: '9.0.0@swift-6' }], ['9.0.0@swift-6'], 'main']
])('webhook ingestion checks Package.swift at the greatest version: %j, %j', async (releases, tags, ref) => {
  const { handler, context } = await setup()
  const info = { id: 42, full_name: 'sample/library', private: false, default_branch: 'main' }
  context.payload.repository = info
  context.octokit.paginate.mockImplementation(async route => route.endsWith('/releases')
    ? releases
    : tags.map(name => ({ name, commit: { sha: 'abc123' } })))
  jest.spyOn(context.octokit, 'request').mockResolvedValue({ data: { commit: { committer: { date: '2025-01-01T00:00:00Z' } } } })
  context.octokit.rest.repos.get.mockResolvedValue({ data: info })
  const pkg = { id: 1, github_id: '42', info, constructor: db.Package, save: jest.fn(), set: jest.fn() }
  db.Package.findOrCreate.mockResolvedValueOnce([pkg, true])
  db.Package.update.mockResolvedValueOnce([1])
  await handler(context)
  expect(context.octokit.rest.repos.getContent).toHaveBeenCalledWith({
    owner: 'sample', repo: 'library', ref, path: 'Package.swift'
  })
  expect(enqueue).toHaveBeenCalledWith(context, pkg, { rerunIfRunning: true })
})
