jest.mock('../lib/add-queue', () => ({ enqueue: jest.fn() }))

const Sequelize = require('sequelize')
const nock = require('nock').default
const { Octokit } = require('@octokit/rest')
const { enqueue } = require('../lib/add-queue')
const { refreshReadme, version } = require('../lib/readme-cache')

const sequelize = new Sequelize(process.env.POSTGRESQL_SERVER || 'postgres://localhost:5432/spr', {
  logging: false, define: { tableName: 'readme_cache_test_' + process.pid + '_' + Date.now() }
})
const Package = require('../models/package')(sequelize, Sequelize.DataTypes)
const info = { id: 42, full_name: 'owner/repo', name: 'repo', owner: { login: 'owner' }, private: false, default_branch: 'main' }
const router = { db: { Package }, get: jest.fn(), post: jest.fn() }
require('../lib/package')(router)
require('../lib/add')(router)
const page = router.get.mock.calls.find(([path]) => path === '/:owner/:repo')[1]
const add = router.post.mock.calls.find(([path]) => path === '/add')[1]
let client

beforeAll(async () => { await Package.sync() })
beforeEach(async () => {
  jest.clearAllMocks()
  await Package.truncate()
  client = {
    repos: { get: jest.fn().mockResolvedValue({ status: 304 }) },
    request: jest.fn().mockResolvedValue({ data: '<p>Updated README</p><img src="logo.png">', headers: { etag: '"html-two"' } })
  }
})
afterEach(() => { nock.cleanAll() })
afterAll(async () => {
  nock.restore()
  await Package.drop()
  await sequelize.close()
})

function stored (values = {}) {
  return Package.create({
    github_id: info.id,
    info,
    processing: false,
    error: null,
    repository_etag: '"repo-one"',
    processed_etag: '"repo-one"',
    latest_release: { tag_name: '1.0.0' },
    dump: { name: 'Library' },
    dependencies: { dependencies: [] },
    tools_version: '6.0',
    readme: '<p>Stored README</p>',
    readme_ref: '1.0.0',
    readme_etag: '"html-one"',
    readme_version: version,
    ...values
  })
}

function request () {
  return { params: { owner: 'owner', repo: 'repo' }, body: { url: 'https://github.com/owner/repo' }, octokitWithPersonalAccessToken: client, flash: jest.fn() }
}

function response () {
  return { status: jest.fn().mockReturnThis(), render: jest.fn(), redirect: jest.fn() }
}

test.each([page, add])('%p updates only the README after a repository 304, without queueing Swift processing', async handler => {
  const pkg = await stored()
  const res = response()
  const next = jest.fn()
  await handler(request(), res, next)
  expect(next).not.toHaveBeenCalled()
  expect(enqueue).not.toHaveBeenCalled()
  expect(client.request).toHaveBeenCalledWith('GET /repos/:owner/:repo/readme', {
    owner: 'owner',
    repo: 'repo',
    ref: '1.0.0',
    headers: { accept: 'application/vnd.github.v3.html', 'if-none-match': '"html-one"' }
  })
  await pkg.reload()
  expect(pkg.readme).toContain('src="https://github.com/owner/repo/raw/1.0.0/logo.png"')
  expect(pkg.readme_etag).toBe('"html-two"')
  expect(pkg).toMatchObject({
    processing: false,
    error: null,
    repository_etag: '"repo-one"',
    processed_etag: '"repo-one"',
    dump: { name: 'Library' },
    dependencies: { dependencies: [] },
    tools_version: '6.0',
    latest_release: { tag_name: '1.0.0' }
  })
})

test.each([true, false])('a README 304 reuses HTML without a database write (Octokit rejection: %s)', async rejects => {
  const pkg = await stored()
  const updated = pkg.updatedAt
  if (rejects) client.request.mockRejectedValueOnce(Object.assign(new Error('Not modified'), { status: 304 }))
  else client.request.mockResolvedValueOnce({ status: 304 })
  expect(await refreshReadme(client, pkg)).toEqual({ changed: false })
  await pkg.reload()
  expect(pkg.readme).toBe('<p>Stored README</p>')
  expect(pkg.readme_etag).toBe('"html-one"')
  expect(pkg.updatedAt).toEqual(updated)
})

test('real Octokit conditional README requests handle 304', async () => {
  const pkg = await stored()
  const api = nock('https://api.github.com', { reqheaders: { accept: 'application/vnd.github.v3.html', 'if-none-match': '"html-one"' } })
    .get('/repos/owner/repo/readme').query({ ref: '1.0.0' }).reply(304)
  await refreshReadme(new Octokit({}), pkg)
  expect(api.isDone()).toBe(true)
})

test.each([
  { readme_ref: '0.9.0' }, { readme_version: null }, { readme_version: version - 1 }, { readme_etag: null }
])('refreshes incompatible or legacy README caches unconditionally: %j', async values => {
  const pkg = await stored(values)
  await refreshReadme(client, pkg)
  expect(client.request.mock.calls[0][1].headers).toEqual({ accept: 'application/vnd.github.v3.html' })
  expect(pkg.readme_ref).toBe('1.0.0')
  expect(pkg.readme_version).toBe(version)
})

test('legacy tagless packages without a saved commit use the default branch', async () => {
  const pkg = await stored({ latest_release: null })
  await refreshReadme(client, pkg)
  expect(client.request).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ ref: 'main' }))
  expect(pkg.readme).toContain('/raw/main/logo.png')
})

test('tagless packages check the saved commit and resolve images at that commit', async () => {
  const ref = 'a'.repeat(40)
  const pkg = await stored({ latest_release: null, processed_commit: ref, readme_ref: ref })
  await refreshReadme(client, pkg)
  expect(client.request).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    ref, headers: { accept: 'application/vnd.github.v3.html', 'if-none-match': '"html-one"' }
  }))
  expect(pkg.readme_ref).toBe(ref)
  expect(pkg.readme).toContain('/raw/' + ref + '/logo.png')
})

test('saved release tags take precedence over the source commit', async () => {
  const pkg = await stored({ processed_commit: 'a'.repeat(40) })
  await refreshReadme(client, pkg)
  expect(client.request).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ ref: '1.0.0' }))
})

test('a different saved commit invalidates the previous README ETag', async () => {
  const ref = 'b'.repeat(40)
  const pkg = await stored({ latest_release: null, processed_commit: ref, readme_ref: 'a'.repeat(40) })
  await refreshReadme(client, pkg)
  expect(client.request).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    ref, headers: { accept: 'application/vnd.github.v3.html' }
  }))
  expect(pkg.readme_ref).toBe(ref)
})

test.each([null, 'a'.repeat(40)])('an in-flight README cannot overwrite a changed saved commit (previous: %s)', async commit => {
  const pkg = await stored({ latest_release: null, processed_commit: commit })
  client.request.mockImplementationOnce(async () => {
    await Package.update({ processed_commit: 'b'.repeat(40) }, { where: { id: pkg.id } })
    return { data: '<p>Stale response</p>' }
  })
  expect((await refreshReadme(client, pkg)).changed).toBe(false)
  await pkg.reload()
  expect(pkg.readme).toBe('<p>Stored README</p>')
})

test('fetches original attachment links only when rendered HTML contains signed downloads', async () => {
  const attachment = 'https://github.com/user-attachments/assets/838fcd55-05c7-4efd-a4c0-fda3c9b214eb'
  const pkg = await stored()
  client.request.mockResolvedValueOnce({ data: '<img src="https://private-user-images.githubusercontent.com/1290461/658067168-838fcd55-05c7-4efd-a4c0-fda3c9b214eb.png?jwt=expired">', headers: { etag: '"new"' } })
    .mockResolvedValueOnce({ data: '![Screenshot](' + attachment + ')' })
  await refreshReadme(client, pkg)
  expect(client.request).toHaveBeenLastCalledWith('GET /repos/:owner/:repo/readme', {
    owner: 'owner', repo: 'repo', ref: '1.0.0', headers: { accept: 'application/vnd.github.v3.raw' }
  })
  expect(pkg.readme).toBe('<img src="' + attachment + '">')
})

test.each([403, 429, 500])('README HTTP %s failures preserve cached HTML and parser status', async status => {
  const pkg = await stored()
  const failure = Object.assign(new Error('GitHub unavailable'), { status })
  client.request.mockRejectedValueOnce(failure)
  await expect(refreshReadme(client, pkg)).rejects.toBe(failure)
  await pkg.reload()
  expect(pkg.readme).toBe('<p>Stored README</p>')
  expect(pkg.readme_etag).toBe('"html-one"')
  expect(pkg.error).toBeNull()
  expect(pkg.processing).toBe(false)
})

test('package pages retain cached content after README failures without queueing processing', async () => {
  await stored()
  const log = jest.spyOn(console, 'error').mockImplementation(() => {})
  client.request.mockRejectedValueOnce(new Error('README unavailable'))
  const res = response()
  try { await page(request(), res) } finally { log.mockRestore() }
  expect(res.render).toHaveBeenCalledWith('package', expect.objectContaining({ package: expect.objectContaining({ readme: '<p>Stored README</p>' }) }))
  expect(enqueue).not.toHaveBeenCalled()
})

test('clears a missing README and briefly caches its absence', async () => {
  const pkg = await stored()
  client.request.mockRejectedValueOnce(Object.assign(new Error('Missing README'), { status: 404 }))
  await refreshReadme(client, pkg)
  expect(pkg.readme).toBeNull()
  expect(pkg.readme_etag).toBeNull()
  await refreshReadme(client, pkg)
  expect(client.request).toHaveBeenCalledTimes(1)
  await refreshReadme(client, pkg, { force: true })
  expect(pkg.readme).toContain('Updated README')
})

test.each(['private', 'version', 'newer README', 'deleted'])('an in-flight response cannot overwrite a concurrent %s change', async change => {
  const pkg = await stored()
  client.request.mockImplementationOnce(async () => {
    if (change === 'deleted') await Package.destroy({ where: { id: pkg.id } })
    else {
      await Package.update(change === 'private'
        ? { info: { ...info, private: true } }
        : change === 'version' ? { latest_release: { tag_name: '2.0.0' } } : { readme: '<p>Newer README</p>', readme_etag: '"newer"' }, { where: { id: pkg.id } })
    }
    return { data: '<p>Stale response</p>' }
  })
  expect((await refreshReadme(client, pkg)).changed).toBe(false)
  const current = await Package.findByPk(pkg.id)
  if (current) expect(current.readme).not.toBe('<p>Stale response</p>')
})

test('simultaneous checks for the same README share one request', async () => {
  const pkg = await stored()
  const other = await Package.findByPk(pkg.id)
  let finish
  client.request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const first = refreshReadme(client, pkg)
  const second = refreshReadme(client, other)
  expect(client.request).toHaveBeenCalledTimes(1)
  finish({ data: '<p>Shared result</p>', headers: { etag: '"shared"' } })
  await Promise.all([first, second])
  expect(pkg.readme).toBe('<p>Shared result</p>')
  expect(other.readme).toBe(pkg.readme)
})
