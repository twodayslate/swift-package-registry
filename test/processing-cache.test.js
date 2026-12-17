jest.mock('dockerode', () => jest.fn(() => ({
  ping: jest.fn().mockResolvedValue(),
  pull: jest.fn().mockResolvedValue(),
  createContainer: jest.fn().mockResolvedValue({
    start: async () => {},
    stop: callback => callback(),
    remove: callback => callback()
  })
})))
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }))
jest.mock('../lib/docker', () => ({ asyncRunCommand: jest.fn() }))

const Sequelize = require('sequelize')
const Docker = require('dockerode')
const { Octokit } = require('@octokit/rest')
const { asyncRunCommand } = require('../lib/docker')
const { parsePackageRequest } = require('../lib/process')
const { savePublicMetadata } = require('../lib/package-visibility')
const { isProcessed } = require('../lib/repository-cache')
const docker = Docker.mock.results[0].value

const sequelize = new Sequelize(process.env.POSTGRESQL_SERVER || 'postgres://localhost:5432/spr', {
  logging: false,
  define: { tableName: 'processing_cache_test_' + process.pid + '_' + Date.now() }
})
const Package = require('../models/package')(sequelize, Sequelize.DataTypes)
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

beforeAll(async () => { await Package.sync() })
beforeEach(async () => {
  jest.clearAllMocks()
  await Package.truncate()
  get = jest.fn().mockResolvedValue({ data: info, headers: { etag } })
  Octokit.mockImplementation(() => ({
    repos: {
      get,
      listReleases: async () => ({ data: [] }),
      getAllTopics: async () => ({ data: { names: ['swift'] } })
    },
    request: async () => ({ data: '<p>Readme</p>' })
  }))
  asyncRunCommand.mockImplementation(async (container, cmd) => ({
    stdout: cmd.includes('tools-version') ? '6.0' : JSON.stringify({ name: 'Library', dependencies: [] }),
    stderr: '',
    data: { ExitCode: 0, ProcessConfig: { entrypoint: cmd[0] } }
  }))
})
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
