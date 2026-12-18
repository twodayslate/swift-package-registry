jest.mock('dockerode', () => jest.fn(() => ({
  ping: jest.fn().mockResolvedValue(),
  pull: jest.fn().mockResolvedValue(),
  modem: { followProgress: jest.fn((stream, callback) => callback()) },
  createContainer: jest.fn().mockResolvedValue({
    start: async () => {},
    stop: callback => callback(),
    remove: callback => callback()
  })
})))
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }))
jest.mock('../lib/docker', () => ({ asyncRunCommand: jest.fn() }))
jest.mock('../lib/initialize-database', () => jest.fn().mockResolvedValue({ backupTable: null }))
jest.mock('../models', () => ({ sequelize: { authenticate: jest.fn() } }))

const Sequelize = require('sequelize')
const Docker = require('dockerode')
const { Octokit } = require('@octokit/rest')
const { asyncRunCommand } = require('../lib/docker')
const { parsePackageRequest } = require('../lib/process')
const { savePublicMetadata } = require('../lib/package-visibility')
const { isProcessed } = require('../lib/repository-cache')
process.env.PROCESS_QUEUE_SIZE = '1'
const { enqueue, isQueued, whenIdle } = require('../lib/add-queue')
const registerApp = require('..')
const docker = Docker.mock.results[0].value

const sequelize = new Sequelize(process.env.POSTGRESQL_SERVER || 'postgres://localhost:5432/spr', {
  logging: false,
  define: { tableName: 'processing_cache_test_' + process.pid + '_' + Date.now() }
})
const Package = require('../models/package')(sequelize, Sequelize.DataTypes)
require('../models').Package = Package
const info = {
  id: 42,
  full_name: 'owner/repo',
  name: 'repo',
  owner: { login: 'owner' },
  private: false,
  default_branch: 'main',
  git_url: 'git://github.com/owner/repo.git'
}
const etag = 'W/"version-one"'
const nextEtag = 'W/"version-two"'
let get
let readmeRequest

const router = { db: { Package }, get: jest.fn(), post: jest.fn() }
require('../lib/add')(router)
const add = router.post.mock.calls.find(([path]) => path === '/add')[1]

async function submitPackage () {
  const req = {
    body: { url: 'https://github.com/owner/repo' },
    octokitWithPersonalAccessToken: { repos: { get } },
    flash: jest.fn()
  }
  const res = { status: jest.fn(), redirect: jest.fn() }
  const next = jest.fn()
  await add(req, res, next)
  await whenIdle()
  expect(next).not.toHaveBeenCalled()
  expect(res.redirect).toHaveBeenCalledWith('owner/repo')
}

beforeAll(async () => { await Package.sync() })
beforeEach(async () => {
  jest.clearAllMocks()
  docker.modem.followProgress.mockImplementation((stream, callback) => callback())
  await Package.truncate()
  get = jest.fn().mockResolvedValue({ data: info, headers: { etag } })
  readmeRequest = jest.fn().mockResolvedValue({ data: '<p>Readme</p>' })
  Octokit.mockImplementation(() => ({
    repos: {
      get,
      listReleases: async () => ({ data: [] }),
      getAllTopics: async () => ({ data: { names: ['swift'] } })
    },
    request: readmeRequest
  }))
  asyncRunCommand.mockImplementation(async (container, cmd) => ({
    stdout: cmd.includes('tools-version') ? '6.0' : JSON.stringify({ name: 'Library', dependencies: [] }),
    stderr: '',
    data: { ExitCode: 0, ProcessConfig: { entrypoint: cmd[0] } }
  }))
})
afterEach(async () => { await whenIdle() })
afterAll(async () => {
  await Package.drop()
  await sequelize.close()
})

test('a successful parser run persists the validator with its output', async () => {
  const pkg = await Package.create({ github_id: 42, info })
  await parsePackageRequest({}, pkg)
  await pkg.reload()
  expect(pkg.dump.name).toBe('Library')
  expect(pkg.repository_etag).toBe(etag)
  expect(pkg.processed_etag).toBe(etag)
  expect(isProcessed(pkg)).toBe(true)
})

test('a forced or retried job still parses after a repository 304', async () => {
  const pkg = await Package.create({ github_id: 42, info, repository_etag: etag })
  get.mockRejectedValueOnce(Object.assign(new Error('Not modified'), { status: 304 }))
  await parsePackageRequest({}, pkg)
  expect(get).toHaveBeenCalledWith({ owner: 'owner', repo: 'repo', headers: { 'if-none-match': etag } })
  expect(docker.createContainer).toHaveBeenCalledTimes(1)
  expect(isProcessed(await pkg.reload())).toBe(true)
})

test('Docker setup failures leave the version eligible for retry', async () => {
  const pkg = await Package.create({ github_id: 42, info, processed_etag: '"older"' })
  docker.ping.mockRejectedValueOnce(new Error('Docker unavailable'))
  await expect(parsePackageRequest({}, pkg)).rejects.toThrow('Docker unavailable')
  await pkg.reload()
  expect(pkg.repository_etag).toBe(etag)
  expect(pkg.processed_etag).toBe('"older"')
  expect(pkg.error).toBe('Docker unavailable')
  expect(isProcessed(pkg)).toBe(false)
})

test('container creation waits for the image download to finish', async () => {
  const pkg = await Package.create({ github_id: 42, info })
  let finishPull
  let started
  const pulling = new Promise(resolve => { started = resolve })
  docker.modem.followProgress.mockImplementationOnce((stream, callback) => {
    finishPull = callback
    started()
  })
  const parsing = parsePackageRequest({}, pkg)
  try {
    await Promise.race([pulling, parsing])
    expect(docker.pull).toHaveBeenCalledWith('swift:latest', { platform: 'linux/amd64' })
    expect(docker.createContainer).not.toHaveBeenCalled()
    expect(asyncRunCommand).not.toHaveBeenCalled()
  } finally {
    if (finishPull) finishPull()
    await parsing
  }
  expect(docker.createContainer).toHaveBeenCalledTimes(1)
  expect(docker.createContainer).toHaveBeenCalledWith(expect.objectContaining({ platform: 'linux/amd64' }))
  expect(isProcessed(await pkg.reload())).toBe(true)
})

test('image download failures skip container creation and remain retryable', async () => {
  const pkg = await Package.create({ github_id: 42, info, processed_etag: '"older"' })
  docker.modem.followProgress.mockImplementationOnce((stream, callback) => callback(new Error('Image download failed')))
  await parsePackageRequest({}, pkg)
  expect(docker.createContainer).not.toHaveBeenCalled()
  expect(asyncRunCommand).not.toHaveBeenCalled()
  await pkg.reload()
  expect(pkg.processing).toBe(false)
  expect(pkg.error).toBe('Image download failed')
  expect(pkg.processed_etag).toBe('"older"')
  expect(isProcessed(pkg)).toBe(false)
})

test('Swift parser failures never advance the successful validator', async () => {
  const pkg = await Package.create({ github_id: 42, info, processed_etag: '"older"' })
  asyncRunCommand.mockRejectedValueOnce(new Error('Unable to clone repository'))
  await parsePackageRequest({}, pkg)
  await pkg.reload()
  expect(pkg.processing).toBe(false)
  expect(pkg.error).toBe('Unable to clone repository')
  expect(pkg.processed_etag).toBe('"older"')
  expect(isProcessed(pkg)).toBe(false)
})

test('metadata fetched during parsing is not incorrectly marked as processed', async () => {
  const pkg = await Package.create({ github_id: 42, info })
  asyncRunCommand.mockImplementationOnce(async () => {
    const concurrent = await Package.findByPk(pkg.id)
    await savePublicMetadata(concurrent, { ...info, description: 'New metadata' }, null, nextEtag)
    return { stdout: '', stderr: '', data: { ExitCode: 0 } }
  })
  await parsePackageRequest({}, pkg)
  await pkg.reload()
  expect(pkg.info.description).toBe('New metadata')
  expect(pkg.repository_etag).toBe(nextEtag)
  expect(pkg.processed_etag).toBe(etag)
  expect(isProcessed(pkg)).toBe(false)
})

test('an older overlapping run persists its own validator and can be refreshed by resubmission', async () => {
  const pkg = await Package.create({ github_id: 42, info, repository_etag: etag, processed_etag: etag, processing: false })
  const older = await Package.findByPk(pkg.id)
  get.mockResolvedValueOnce({ data: info, headers: { etag } })
    .mockResolvedValue({ data: info, headers: { etag: nextEtag } })
  const container = {
    start: async () => {},
    stop: callback => callback(),
    remove: callback => callback()
  }
  docker.createContainer.mockResolvedValueOnce({ ...container, id: 'older' })
    .mockResolvedValueOnce({ ...container, id: 'newer' })
  let releaseOlder
  const blocked = new Promise(resolve => { releaseOlder = resolve })
  let startOlder
  const started = new Promise(resolve => { startOlder = resolve })
  asyncRunCommand.mockImplementation(async (container, cmd) => {
    if (container.id === 'older' && cmd[0] === 'git') {
      startOlder()
      await blocked
    }
    return {
      stdout: cmd.includes('tools-version') ? '6.0' : JSON.stringify({ name: container.id === 'older' ? 'Older' : 'Newer', dependencies: [] }),
      stderr: '',
      data: { ExitCode: 0 }
    }
  })
  const olderJob = parsePackageRequest({}, older)
  try {
    await started
    await parsePackageRequest({}, await Package.findByPk(pkg.id))
    await pkg.reload()
    expect(pkg.dump.name).toBe('Newer')
    expect(isProcessed(pkg)).toBe(true)
  } finally {
    releaseOlder()
    await olderJob
  }
  await pkg.reload()
  expect(pkg.dump.name).toBe('Older')
  expect(pkg.repository_etag).toBe(nextEtag)
  expect(pkg.processed_etag).toBe(etag)
  expect(isProcessed(pkg)).toBe(false)

  await submitPackage()
  await pkg.reload()
  expect(pkg.dump.name).toBe('Newer')
  expect(pkg.processed_etag).toBe(nextEtag)
  expect(isProcessed(pkg)).toBe(true)
})

test.each([500, 403, undefined])('a README failure (%s) remains retryable after a repository 304', async status => {
  const pkg = await Package.create({ github_id: 42, info, processed_etag: '"older"' })
  const failure = Object.assign(new Error('README unavailable'), { status })
  readmeRequest.mockRejectedValueOnce(failure)
  await expect(parsePackageRequest({}, pkg)).rejects.toBe(failure)
  await pkg.reload()
  expect(pkg.processing).toBe(false)
  expect(pkg.error).toBe(failure.message)
  expect(pkg.processed_etag).toBe('"older"')
  expect(isProcessed(pkg)).toBe(false)

  get.mockRejectedValue(Object.assign(new Error('Not modified'), { status: 304 }))
  readmeRequest.mockResolvedValue({ data: '<p>Recovered README</p>' })
  await submitPackage()
  await pkg.reload()
  expect(pkg.readme).toBe('<p>Recovered README</p>')
  expect(pkg.error).toBeNull()
  expect(pkg.processed_etag).toBe(etag)
  expect(isProcessed(pkg)).toBe(true)
})

test('a missing README (404) still permits successful processing', async () => {
  const pkg = await Package.create({ github_id: 42, info })
  readmeRequest.mockRejectedValueOnce(Object.assign(new Error('No README'), { status: 404 }))
  await parsePackageRequest({}, pkg)
  await pkg.reload()
  expect(pkg.readme).toBeNull()
  expect(pkg.error).toBeNull()
  expect(isProcessed(pkg)).toBe(true)
})

test.each([false, true])('new releases during parsing refresh the stored release and manifest (first run fails: %s)', async fails => {
  const pkg = await Package.create({ github_id: info.id, info })
  let tag = '1.0.0'
  const release = () => ({ tag_name: tag, draft: false, prerelease: false })
  const metadata = () => ({ ...info, description: tag })
  get.mockImplementation(async () => ({ data: metadata(), headers: { etag: '"' + tag + '"' } }))
  Octokit.mockImplementation(() => ({
    repos: {
      get,
      listReleases: async () => ({ data: [release()] }),
      getAllTopics: async () => ({ data: { names: ['swift'] } })
    },
    request: readmeRequest
  }))
  const log = Object.assign(jest.fn(), { info: jest.fn() })
  const app = { log, on: jest.fn() }
  await registerApp(app)
  const webhook = app.on.mock.calls.find(([events]) => Array.isArray(events) && events.includes('release'))[1]
  const publish = () => webhook({
    payload: { repository: metadata() },
    octokit: {
      rest: {
        repos: {
          getLatestRelease: async () => ({ data: release() }),
          getContent: async () => ({ data: {} }),
          get: async () => ({ data: metadata() })
        }
      }
    }
  })
  let start
  const started = new Promise(resolve => { start = resolve })
  let finish
  const blocked = new Promise(resolve => { finish = resolve })
  const refs = []
  asyncRunCommand.mockImplementation(async (container, cmd) => {
    if (cmd[0] === 'git') {
      container.ref = cmd[cmd.indexOf('--branch') + 1]
      refs.push(container.ref)
      if (refs.length === 1) {
        start()
        await blocked
        if (fails) throw new Error('Unable to clone the old release')
      }
    }
    return {
      stdout: cmd.includes('tools-version') ? '6.0' : JSON.stringify({ name: container.ref, dependencies: [] }),
      stderr: '',
      data: { ExitCode: 0 }
    }
  })
  try {
    enqueue({}, pkg)
    await started
    tag = '2.0.0'
    await publish()
    await publish()
    tag = '3.0.0'
    await publish()
    expect(isQueued(pkg)).toBe(true)
    expect(refs).toEqual(['1.0.0'])
  } finally {
    finish()
    await whenIdle()
  }
  await pkg.reload()
  expect(refs).toEqual(['1.0.0', '3.0.0'])
  expect(pkg.latest_release.tag_name).toBe('3.0.0')
  expect(pkg.dump.name).toBe('3.0.0')
  expect(pkg.repository_etag).toBe('"3.0.0"')
  expect(pkg.processed_etag).toBe('"3.0.0"')
  expect(isProcessed(pkg)).toBe(true)
  expect(isQueued(pkg)).toBe(false)
})
