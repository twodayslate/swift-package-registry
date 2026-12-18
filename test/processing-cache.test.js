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
    octokitWithPersonalAccessToken: new Octokit({}),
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
      getAllTopics: async () => ({ data: { names: ['swift'] } })
    },
    paginate: async () => [],
    request: readmeRequest
  }))
  asyncRunCommand.mockImplementation(async (container, cmd) => ({
    stdout: cmd[1] === 'rev-parse' ? 'a'.repeat(40) : cmd.includes('tools-version') ? '6.0' : JSON.stringify({ name: 'Library', dependencies: [] }),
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
  expect(pkg.processed_ref).toBe('main')
  expect(pkg.processed_commit).toBe('a'.repeat(40))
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
  const pkg = await Package.create({ github_id: 42, info, repository_etag: etag, processed_etag: etag, processing: false, processed_ref: 'main', processed_commit: 'a'.repeat(40) })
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
      stdout: cmd[1] === 'rev-parse' ? (container.id === 'older' ? 'a' : 'b').repeat(40) : cmd.includes('tools-version') ? '6.0' : JSON.stringify({ name: container.id === 'older' ? 'Older' : 'Newer', dependencies: [] }),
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
    expect(pkg.processed_commit).toBe('b'.repeat(40))
    expect(isProcessed(pkg)).toBe(true)
  } finally {
    releaseOlder()
    await olderJob
  }
  await pkg.reload()
  expect(pkg.dump.name).toBe('Older')
  expect(pkg.processed_commit).toBe('a'.repeat(40))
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

test('persists README image URLs relative to the README location and selected ref', async () => {
  const pkg = await Package.create({ github_id: 42, info })
  readmeRequest.mockResolvedValueOnce({ data: '<div id="readme" data-path="docs/README.md"><img src="./assets/logo.png"><a href="#usage">Usage</a></div>' })
  await parsePackageRequest({}, pkg)
  await pkg.reload()
  expect(pkg.readme).toContain('src="https://github.com/owner/repo/raw/main/docs/assets/logo.png"')
  expect(pkg.readme).toContain('href="#usage"')
  expect(pkg.error).toBeNull()
  expect(isProcessed(pkg)).toBe(true)
})

test.each([
  [[], ['v1.9.0', 'v1.10.0'], 'v1.10.0'],
  [[{ tag_name: '1.0.0' }], ['v1.10.0'], 'v1.10.0'],
  [[{ tag_name: '1.9.0' }, { tag_name: 'v2.0.0', body: 'Release notes' }], ['1.10.0', 'v2.0.0'], 'v2.0.0'],
  [[{ tag_name: '1.1.0', prerelease: true, body: 'Preview notes' }, { tag_name: '1.0.0', body: 'Release notes' }], ['1.0.0', '1.1.0'], '1.0.0'],
  [[], ['1.0.0', 'v1.2'], 'v1.2'],
  [[], ['1.0.0', '9.0.0@swift-6'], '1.0.0'],
  [[], ['1.0.0', '1.2.0-beta.1'], '1.2.0-beta.1']
])('parses the greatest version and reads its README: %j, %j', async (releases, tags, expected) => {
  const pkg = await Package.create({ github_id: 42, info })
  const date = '2025-01-02T03:04:05Z'
  const render = jest.fn().mockResolvedValue({ data: '<p>Release notes</p>' })
  readmeRequest.mockImplementation(async route => route.endsWith('/readme')
    ? { data: '<p>Readme</p><img src="./assets/logo.png">' }
    : { data: { commit: { committer: { date } } } })
  Octokit.mockImplementation(() => ({
    repos: { get, getAllTopics: async () => ({ data: { names: ['swift'] } }) },
    paginate: async route => route.endsWith('/releases')
      ? releases
      : tags.map(name => ({ name, commit: { sha: 'abc123' } })),
    request: readmeRequest,
    markdown: { render }
  }))
  await parsePackageRequest({}, pkg)
  await pkg.reload()
  expect(pkg.latest_release.tag_name).toBe(expected)
  expect(docker.pull).toHaveBeenCalledTimes(1)
  expect(docker.pull).toHaveBeenCalledWith('swift:latest', { platform: 'linux/amd64' })
  expect(docker.createContainer).toHaveBeenCalledWith(expect.objectContaining({ Image: 'swift:latest' }))
  expect(readmeRequest).toHaveBeenCalledWith('GET /repos/:owner/:repo/readme', expect.objectContaining({ ref: expected }))
  expect(pkg.readme).toContain('src="https://github.com/owner/repo/raw/' + encodeURIComponent(expected) + '/assets/logo.png"')
  expect(asyncRunCommand).toHaveBeenCalledWith(expect.anything(), [
    'git', 'clone', 'https://github.com/owner/repo.git', '--recurse-submodules', '--branch', expected, '--single-branch', 'package'
  ], '/usr/src/')
  if (releases.some(release => release.tag_name === expected && release.body)) {
    expect(render).toHaveBeenCalledWith({ text: 'Release notes', mode: 'gfm', context: info.full_name })
    expect(pkg.latest_release.body).toBe('<p>Release notes</p>')
  } else {
    expect(render).not.toHaveBeenCalled()
    expect(pkg.latest_release).toMatchObject({ body: '', created_at: date, published_at: date })
  }
  expect(isProcessed(pkg)).toBe(true)
})

test('falling back to the default branch clears stale release metadata', async () => {
  const pkg = await Package.create({ github_id: 42, info, latest_release: { tag_name: '1.0.0' } })
  await parsePackageRequest({}, pkg)
  await pkg.reload()
  expect(pkg.latest_release).toBeNull()
  expect(readmeRequest).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ ref: 'main' }))
  expect(asyncRunCommand).toHaveBeenCalledWith(expect.anything(), expect.arrayContaining(['--branch', 'main']), '/usr/src/')
  expect(isProcessed(pkg)).toBe(true)
})

test('a tag API failure leaves processing retryable without parsing the default branch', async () => {
  const pkg = await Package.create({ github_id: 42, info, processed_etag: '"older"' })
  Octokit.mockImplementation(() => ({
    repos: { get },
    paginate: async route => {
      if (route.endsWith('/tags')) throw new Error('Tags unavailable')
      return []
    }
  }))
  await expect(parsePackageRequest({}, pkg)).rejects.toThrow('Tags unavailable')
  await pkg.reload()
  expect(pkg.processing).toBe(false)
  expect(pkg.error).toBe('Tags unavailable')
  expect(pkg.processed_etag).toBe('"older"')
  expect(isProcessed(pkg)).toBe(false)
  expect(asyncRunCommand).not.toHaveBeenCalled()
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
      getAllTopics: async () => ({ data: { names: ['swift'] } })
    },
    paginate: async route => route.endsWith('/releases') ? [release()] : [{ name: tag }],
    request: readmeRequest
  }))
  const log = Object.assign(jest.fn(), { info: jest.fn() })
  const app = { log, on: jest.fn() }
  await registerApp(app)
  const webhook = app.on.mock.calls.find(([events]) => Array.isArray(events) && events.includes('release'))[1]
  const publish = () => webhook({
    payload: { repository: metadata() },
    octokit: {
      paginate: async route => route.endsWith('/releases') ? [release()] : [{ name: tag }],
      rest: {
        repos: {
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
    if (cmd[0] === 'git' && cmd[1] === 'clone') {
      container.ref = cmd[cmd.indexOf('--branch') + 1]
      refs.push(container.ref)
      if (refs.length === 1) {
        start()
        await blocked
        if (fails) throw new Error('Unable to clone the old release')
      }
    }
    return {
      stdout: cmd[1] === 'rev-parse' ? 'c'.repeat(40) : cmd.includes('tools-version') ? '6.0' : JSON.stringify({ name: container.ref, dependencies: [] }),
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
