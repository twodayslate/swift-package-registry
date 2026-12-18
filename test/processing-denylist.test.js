jest.mock('dockerode', () => jest.fn(() => ({ ping: jest.fn() })))
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }))

const Docker = require('dockerode')
const { Octokit } = require('@octokit/rest')
const { skippedError } = require('../lib/package-visibility')
const processors = require('../lib/process')
const docker = Docker.mock.results[0].value

beforeEach(() => jest.clearAllMocks())

function storedPackage (fields) {
  return {
    id: 1,
    constructor: { update: jest.fn().mockResolvedValue([1]) },
    set (key, value) { this[key] = value },
    save: jest.fn(),
    ...fields
  }
}

test.each(['parsePackageRequest', 'parsePackageContext', 'parsePackageRobot'])('%s skips existing denied records before GitHub or Docker access', async method => {
  const record = { processing: true, info: { full_name: 'AIROVO/RVA' }, save: jest.fn() }
  await expect(processors[method]({}, record)).resolves.toBe(record)
  expect(Octokit).not.toHaveBeenCalled()
  expect(docker.ping).not.toHaveBeenCalled()
  expect(record).toMatchObject({ processing: false, error: skippedError })
  expect(record.save).toHaveBeenCalledWith({ fields: ['processing', 'error'] })
})

test('skips a legacy denied record without info', async () => {
  const record = { processing: true, full_name: 'airovo/rva', save: jest.fn() }
  await expect(processors.parsePackageRobot({}, record)).resolves.toBe(record)
  expect(Octokit).not.toHaveBeenCalled()
  expect(record).toMatchObject({ processing: false, error: skippedError })
  expect(record.save).toHaveBeenCalledWith({ fields: ['processing', 'error'] })
})

test.each([
  { info: { full_name: 'old-owner/old-name' } },
  { full_name: 'old-owner/old-name' }
])('checks canonical names before processing stale or legacy records: %j', async fields => {
  const get = jest.fn().mockResolvedValue({ data: { full_name: 'airovo/rva' } })
  Octokit.mockImplementation(() => ({ repos: { get } }))
  const record = { ...fields, processing: true, save: jest.fn() }
  await expect(processors.parsePackageRobot({}, record)).resolves.toBe(record)
  expect(get).toHaveBeenCalledWith({ owner: 'old-owner', repo: 'old-name' })
  expect(docker.ping).not.toHaveBeenCalled()
  expect(record).toMatchObject({ processing: false, error: skippedError })
  expect(record.save).toHaveBeenCalledWith({ fields: ['processing', 'error'] })
})

test('continues to Docker for the separate Swift repository', async () => {
  const info = { full_name: 'airovo/rva-swift' }
  const get = jest.fn().mockResolvedValue({ data: info })
  Octokit.mockImplementation(() => ({ repos: { get } }))
  const stop = new Error('Stop before starting Docker in this unit test')
  docker.ping.mockRejectedValueOnce(stop)
  await expect(processors.parsePackageRobot({}, storedPackage({ info }))).rejects.toBe(stop)
  expect(get).toHaveBeenCalledWith({ owner: 'airovo', repo: 'rva-swift' })
  expect(docker.ping).toHaveBeenCalledTimes(1)
})

test('a Docker outage records the error and releases a new package for retry', async () => {
  const info = { id: 42, full_name: 'owner/repo' }
  const record = storedPackage({ github_id: '42', info, processing: true, error: null })
  Octokit.mockImplementation(() => ({ repos: { get: async () => ({ data: info }) } }))
  const failure = new Error('connect ECONNREFUSED /var/run/docker.sock')
  docker.ping.mockRejectedValueOnce(failure)
  await expect(processors.parsePackageRequest({}, record)).rejects.toBe(failure)
  expect(record).toMatchObject({ processing: false, error: failure.message })
  expect(record.save).toHaveBeenLastCalledWith({ fields: ['processing', 'error'] })
})

test('refreshes a renamed repository before requesting releases and the default branch', async () => {
  const info = { id: 42, full_name: 'new/name', owner: { login: 'new' }, name: 'name', default_branch: 'main' }
  const record = storedPackage({ github_id: '42', info: { full_name: 'old/repo', default_branch: 'master' } })
  const paginate = jest.fn().mockResolvedValue([])
  const request = jest.fn().mockRejectedValue(Object.assign(new Error('No README'), { status: 404 }))
  const stop = new Error('Stop before pulling Docker image')
  const repos = { get: async () => ({ data: info }), getAllTopics: jest.fn().mockRejectedValue(stop) }
  Octokit.mockImplementation(() => ({ repos, request, paginate }))
  await expect(processors.parsePackageRequest({}, record)).rejects.toBe(stop)
  expect(record.info).toEqual(info)
  expect(record.constructor.update).toHaveBeenCalledWith({ info, repository_etag: null }, expect.any(Object))
  expect(paginate).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/releases', { owner: 'new', repo: 'name', per_page: 100 })
  expect(paginate).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/tags', { owner: 'new', repo: 'name', per_page: 100 })
  expect(request).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ ref: 'main' }))
})

test.each([{ github_id: '42' }, { github_id: null }])('rejects a reused repository name before replacing metadata %j', async fields => {
  const info = { id: 42, full_name: 'owner/repo' }
  const record = { ...fields, info, processing: true, save: jest.fn() }
  Octokit.mockImplementation(() => ({ repos: { get: async () => ({ data: { ...info, id: 43 } }) } }))
  await expect(processors.parsePackageRequest({}, record)).rejects.toThrow('repository ID changed')
  expect(record.info).toBe(info)
  expect(record.processing).toBe(false)
  expect(docker.ping).not.toHaveBeenCalled()
  expect(record.save).toHaveBeenCalledTimes(1)
  expect(record.save).toHaveBeenCalledWith({ fields: ['processing', 'error'] })
})

test('a newly private repository leaves processing without saving private metadata', async () => {
  const info = { full_name: 'owner/repo', id: 42 }
  const record = { info, processing: true, save: jest.fn() }
  const get = jest.fn().mockResolvedValue({ data: { ...info, private: true, description: 'private data' } })
  Octokit.mockImplementation(() => ({ repos: { get } }))
  await processors.parsePackageRequest({}, record)
  expect(record.info).toEqual({ ...info, private: true })
  expect(record.processing).toBe(false)
  expect(record.save).toHaveBeenCalledTimes(1)
  expect(record.save).toHaveBeenCalledWith({ fields: ['info', 'processing'] })
  expect(docker.ping).not.toHaveBeenCalled()
})
