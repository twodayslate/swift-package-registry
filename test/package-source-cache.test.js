jest.mock('../lib/add-queue', () => ({ enqueue: jest.fn() }))

const Sequelize = require('sequelize')
const { enqueue } = require('../lib/add-queue')
const reusePackageSource = require('../lib/package-source-cache')
const { version } = require('../lib/readme-cache')

const sequelize = new Sequelize(process.env.POSTGRESQL_SERVER || 'postgres://localhost:5432/spr', {
  logging: false, define: { tableName: 'package_source_test_' + process.pid + '_' + Date.now() }
})
const Package = require('../models/package')(sequelize, Sequelize.DataTypes)
const info = { id: 42, full_name: 'owner/repo', name: 'repo', owner: { login: 'owner' }, private: false, default_branch: 'main' }
const router = { db: { Package }, get: jest.fn(), post: jest.fn() }
require('../lib/add')(router)
const add = router.post.mock.calls.find(([path]) => path === '/add')[1]
let client
let head
let files
let status

beforeAll(async () => { await Package.sync() })
beforeEach(async () => {
  jest.clearAllMocks()
  await Package.truncate()
  head = 'new-commit'
  files = [{ filename: 'README.md', status: 'modified' }]
  status = 'ahead'
  client = {
    repos: { get: jest.fn().mockResolvedValue({ status: 304 }) },
    paginate: jest.fn().mockResolvedValue([]),
    request: jest.fn(async route => {
      if (route.includes('/commits/')) return { data: { sha: head } }
      if (route.includes('/compare/')) return { data: { status, files } }
      return { data: '<p>New documentation</p>', headers: { etag: '"new-readme"' } }
    })
  }
})
afterAll(async () => {
  await Package.drop()
  await sequelize.close()
})

function stored (values = {}) {
  return Package.create({
    github_id: info.id,
    info,
    processing: false,
    error: null,
    repository_etag: '"repo-two"',
    processed_etag: '"repo-one"',
    processed_ref: 'main',
    processed_commit: 'old-commit',
    dump: { name: 'Parsed package' },
    tools_version: '6.0',
    readme: '<p>Old documentation</p>',
    readme_ref: 'main',
    readme_etag: '"old-readme"',
    readme_version: version,
    ...values
  })
}

test('an add after a README-only commit updates documentation without queueing Docker processing', async () => {
  const pkg = await stored()
  const req = { body: { url: 'https://github.com/owner/repo' }, octokitWithPersonalAccessToken: client, flash: jest.fn() }
  const res = { redirect: jest.fn() }
  const next = jest.fn()
  await add(req, res, next)
  expect(next).not.toHaveBeenCalled()
  expect(enqueue).not.toHaveBeenCalled()
  expect(client.request).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/compare/{base}...{head}', {
    owner: 'owner', repo: 'repo', base: 'old-commit', head: 'new-commit'
  })
  await pkg.reload()
  expect(pkg.readme).toBe('<p>New documentation</p>')
  expect(pkg.processed_commit).toBe('new-commit')
  expect(pkg.processed_etag).toBe('"repo-two"')
  expect(pkg.dump).toEqual({ name: 'Parsed package' })
  expect(pkg.tools_version).toBe('6.0')
  expect(pkg.processing).toBe(false)
})

test('metadata-only changes reuse an identical source commit without a file comparison', async () => {
  const pkg = await stored()
  head = 'old-commit'
  expect(await reusePackageSource(client, pkg)).toBe(true)
  expect(client.request).toHaveBeenCalledTimes(1)
  expect(pkg.processed_etag).toBe('"repo-two"')
})

test.each([
  [{ filename: 'docs/README.md', status: 'modified' }],
  [{ filename: 'README.md', previous_filename: 'docs/README.md', status: 'renamed' }],
  [{ filename: 'README.rst', status: 'modified' }, { filename: '.github/README.md', status: 'added' }]
].map(changes => [changes]))('reuses parser output for README-only changes: %j', async changes => {
  const pkg = await stored()
  files = changes
  expect(await reusePackageSource(client, pkg)).toBe(true)
})

test.each([
  [{ filename: 'Package.swift', status: 'modified' }],
  [{ filename: 'Sources/Library.swift', status: 'modified' }],
  [{ filename: 'README.swift', status: 'modified' }],
  [{ filename: 'README.md', previous_filename: 'Sources/Library.swift', status: 'renamed' }],
  [{ filename: 'README.md' }, { filename: 'Package.resolved' }],
  Array.from({ length: 300 }, () => ({ filename: 'README.md' })),
  []
].map((changes, scenario) => ({ changes, scenario })))('requires full processing for unproven comparison $scenario', async ({ changes }) => {
  const pkg = await stored()
  files = changes
  expect(await reusePackageSource(client, pkg)).toBe(false)
  expect((await pkg.reload()).processed_etag).toBe('"repo-one"')
})

test('code changes still queue normal processing on add', async () => {
  await stored()
  files = [{ filename: 'Sources/Library.swift' }]
  const next = jest.fn()
  await add({ body: { url: 'https://github.com/owner/repo' }, octokitWithPersonalAccessToken: client, flash: jest.fn() }, { redirect: jest.fn() }, next)
  expect(next).not.toHaveBeenCalled()
  expect(enqueue).toHaveBeenCalledTimes(1)
  expect(client.request).not.toHaveBeenCalledWith('GET /repos/:owner/:repo/readme', expect.anything())
})

test('a missing comparison queues normal processing without changing cached parser output', async () => {
  const pkg = await stored()
  client.request.mockResolvedValueOnce({ data: { sha: head } })
    .mockRejectedValueOnce(Object.assign(new Error('Comparison not found'), { status: 404 }))
  const next = jest.fn()
  const res = { redirect: jest.fn() }
  await add({ body: { url: 'https://github.com/owner/repo' }, octokitWithPersonalAccessToken: client, flash: jest.fn() }, res, next)
  expect(next).not.toHaveBeenCalled()
  expect(res.redirect).toHaveBeenCalledWith('owner/repo')
  expect(enqueue).toHaveBeenCalledTimes(1)
  expect(client.request).toHaveBeenLastCalledWith('GET /repos/{owner}/{repo}/compare/{base}...{head}', {
    owner: 'owner', repo: 'repo', base: 'old-commit', head: 'new-commit'
  })
  await pkg.reload()
  expect(pkg.processed_commit).toBe('old-commit')
  expect(pkg.processed_etag).toBe('"repo-one"')
  expect(pkg.dump).toEqual({ name: 'Parsed package' })
  expect(pkg.readme).toBe('<p>Old documentation</p>')
})

test.each([403, 429, 500])('a comparison HTTP %s failure remains retryable without queueing processing', async status => {
  const pkg = await stored()
  const failure = Object.assign(new Error('GitHub temporarily unavailable'), { status })
  client.request.mockResolvedValueOnce({ data: { sha: head } }).mockRejectedValueOnce(failure)
  const next = jest.fn()
  const res = { redirect: jest.fn() }
  const log = jest.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await add({ body: { url: 'https://github.com/owner/repo' }, octokitWithPersonalAccessToken: client, flash: jest.fn() }, res, next)
  } finally { log.mockRestore() }
  expect(next).toHaveBeenCalledWith(failure)
  expect(res.redirect).not.toHaveBeenCalled()
  expect(enqueue).not.toHaveBeenCalled()
  await pkg.reload()
  expect(pkg.processed_commit).toBe('old-commit')
  expect(pkg.processed_etag).toBe('"repo-one"')
})

test('a missing current source commit is not treated as a missing comparison', async () => {
  const pkg = await stored()
  const failure = Object.assign(new Error('Source commit not found'), { status: 404 })
  client.request.mockRejectedValueOnce(failure)
  await expect(reusePackageSource(client, pkg)).rejects.toBe(failure)
  expect(client.request).toHaveBeenCalledTimes(1)
  expect(pkg.processed_commit).toBe('old-commit')
  expect(pkg.processed_etag).toBe('"repo-one"')
})

test.each(['diverged', 'behind'])('requires processing after history becomes %s', async history => {
  const pkg = await stored()
  status = history
  expect(await reusePackageSource(client, pkg)).toBe(false)
})

test('a newly selected version tag requires package processing', async () => {
  const pkg = await stored()
  client.paginate.mockImplementation(async route => route.endsWith('/releases') ? [{ tag_name: '2.0.0' }] : [{ name: '2.0.0', commit: { sha: 'new' } }])
  expect(await reusePackageSource(client, pkg)).toBe(false)
  expect(client.request).not.toHaveBeenCalled()
})

test.each([{ processing: true }, { error: 'Parse failed' }, { processed_commit: null }])('incomplete or untracked parser state remains eligible for processing: %j', async values => {
  const pkg = await stored(values)
  expect(await reusePackageSource(client, pkg)).toBe(false)
  expect(client.paginate).not.toHaveBeenCalled()
})

test('a concurrent metadata change cannot be incorrectly marked processed', async () => {
  const pkg = await stored()
  client.request.mockImplementationOnce(async () => {
    await Package.update({ repository_etag: '"newer"' }, { where: { id: pkg.id } })
    return { data: { sha: 'old-commit' } }
  })
  expect(await reusePackageSource(client, pkg)).toBe(false)
  await pkg.reload()
  expect(pkg.repository_etag).toBe('"newer"')
  expect(pkg.processed_etag).toBe('"repo-one"')
})

test('concurrent README-only checks both reuse parser output without queueing a rebuild', async () => {
  const first = await stored()
  const second = await Package.findByPk(first.id)
  const results = await Promise.all([reusePackageSource(client, first), reusePackageSource(client, second)])
  expect(results).toEqual([true, true])
  expect(first.processed_commit).toBe('new-commit')
  expect(second.processed_commit).toBe('new-commit')
  expect(enqueue).not.toHaveBeenCalled()
})
