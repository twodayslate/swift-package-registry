jest.mock('../lib/initialize-database', () => jest.fn().mockResolvedValue({ backupTable: null }))
jest.mock('../lib/process', () => ({ parsePackageContext: jest.fn().mockResolvedValue() }))
jest.mock('../models', () => {
  const Sequelize = require('sequelize')
  return {
    Sequelize,
    sequelize: { authenticate: jest.fn(), cast: Sequelize.cast, json: Sequelize.json, col: Sequelize.col, fn: Sequelize.fn, where: Sequelize.where },
    Package: { count: jest.fn().mockResolvedValue(0), findAll: jest.fn().mockResolvedValue([]), findOne: jest.fn(), update: jest.fn() },
    User: { findOrCreate: jest.fn() }
  }
})

const nock = require('nock').default
const start = require('../app')
const { createHmac } = require('crypto')
const { createServer } = require('net')
const { once } = require('events')
const fs = require('fs')
const db = require('../models')

const secret = 'test-webhook-secret'
const repository = { id: 42, full_name: 'owner/repo', private: false, description: 'Updated by webhook' }
let server
let origin
let github

beforeAll(async () => {
  nock.disableNetConnect()
  nock.enableNetConnect('127.0.0.1')
  github = nock('https://api.github.com').persist().get('/app').reply(200, {
    name: 'Swift Package Registry', html_url: 'https://github.com/apps/registry', owner: { id: 1 }
  })
  server = await startRunner()
  origin = 'http://127.0.0.1:' + server.port
})

async function startRunner (env = {}) {
  const portFinder = createServer().listen(0, '127.0.0.1')
  await once(portFinder, 'listening')
  const port = portFinder.address().port
  await new Promise(resolve => portFinder.close(resolve))
  const envDirectory = fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'spr-runner-'))
  fs.writeFileSync(require('path').join(envDirectory, '.env'), '')
  const cwd = jest.spyOn(process, 'cwd').mockReturnValue(envDirectory)
  try {
    return await start({
      env: {
        NODE_ENV: 'production',
        APP_ID: '123',
        PRIVATE_KEY: fs.readFileSync(require('path').join(__dirname, 'fixtures/mock-cert.pem'), 'utf8'),
        WEBHOOK_SECRET: secret,
        WEBHOOK_PATH: '',
        HOST: '',
        PORT: String(port),
        LOG_LEVEL: 'fatal',
        WEBHOOK_PROXY_URL: '',
        ...env
      }
    })
  } finally {
    cwd.mockRestore()
    fs.rmSync(envDirectory, { recursive: true, force: true })
  }
}

afterAll(async () => {
  if (server) await server.stop()
  nock.cleanAll()
  nock.restore()
  nock.enableNetConnect()
})

test('the production runner serves the registry homepage without the old Probot redirect patch', async () => {
  const response = await fetch(origin, { redirect: 'manual' })
  expect(server.host).toBe('0.0.0.0')
  expect(response.status).toBe(200)
  expect(response.headers.get('location')).toBeNull()
  const html = await response.text()
  expect(html).toContain('Popular Swift Packages')
  expect(html).toContain('/vendor/bootstrap/js/bootstrap.bundle.min.js')
  expect(github.isDone()).toBe(true)
  const head = await fetch(origin, { method: 'HEAD', redirect: 'manual' })
  expect(head.status).toBe(200)
  expect(head.headers.get('location')).toBeNull()
})

test.each([
  ['/login', 'Sign in with GitHub'], ['/add', 'Add a Swift package'], ['/search?term=swift', 'Search']
])('renders the website at %s', async (path, text) => {
  const response = await fetch(origin + path)
  expect(response.status).toBe(200)
  expect(await response.text()).toContain(text)
})

test.each([
  '/css/style.css', '/js/mod.js', '/vendor/bootstrap/css/bootstrap.min.css',
  '/vendor/bootstrap/js/bootstrap.bundle.min.js', '/vendor/fontawesome/css/all.min.css',
  '/vendor/fontawesome/webfonts/fa-brands-400.woff2',
  '/vendor/github-markdown/github-markdown-light.css', '/vendor/clipboard/clipboard.min.js',
  '/vendor/github-buttons/buttons.js'
])('serves the website asset %s', async path => {
  const response = await fetch(origin + path)
  expect(response.status).toBe(200)
  expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0)
})

test('GitHub login still redirects to the OAuth authorization endpoint', async () => {
  const response = await fetch(origin + '/auth/github/login', { redirect: 'manual' })
  expect(response.status).toBe(302)
  const location = new URL(response.headers.get('location'))
  expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize')
  expect(location.searchParams.get('redirect_uri')).toBe(origin + '/auth/github/callback')
})

test('OAuth callback stores a token and the updated Octokit and UUID packages restore the user session', async () => {
  process.env.UUID_NAMESPACE = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
  const token = nock('https://github.com').post('/login/oauth/access_token', body => body.code === 'test-code')
    .reply(200, { access_token: 'oauth-test-token' })
  const user = nock('https://api.github.com').get('/user').matchHeader('authorization', 'token oauth-test-token')
    .reply(200, { id: 123, login: 'test-user' })
  const record = { save: jest.fn(), isMod: false }
  db.User.findOrCreate.mockResolvedValue([record, true])
  const callback = await fetch(origin + '/auth/github/callback?code=test-code', { redirect: 'manual' })
  expect(callback.status).toBe(302)
  const response = await fetch(origin + '/login', {
    redirect: 'manual', headers: { Cookie: callback.headers.get('set-cookie').split(';')[0] }
  })
  expect(response.status).toBe(302)
  expect(response.headers.get('location')).toBe('/')
  expect(db.User.findOrCreate).toHaveBeenCalledWith(expect.objectContaining({
    defaults: expect.objectContaining({ github_login: 'test-user', uuid: expect.stringMatching(/^[\da-f-]{36}$/) })
  }))
  expect(token.isDone()).toBe(true)
  expect(user.isDone()).toBe(true)
})

async function webhook ({
  signature,
  url = origin + '/',
  event = 'star',
  payload = { action: 'created', installation: { id: 2 }, repository }
} = {}) {
  const body = JSON.stringify(payload)
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': 'test-delivery',
      'x-hub-signature-256': signature || 'sha256=' + createHmac('sha256', secret).update(body).digest('hex')
    },
    body
  })
}

test('a signed webhook at / authenticates the installation and updates repository metadata alongside the homepage', async () => {
  const token = nock('https://api.github.com').post('/app/installations/2/access_tokens')
    .reply(201, { token: 'installation-token', expires_at: new Date(Date.now() + 3600000).toISOString() })
  const repo = nock('https://api.github.com').get('/repos/owner/repo').reply(200, repository)
  const record = { id: 1, github_id: '42', info: repository, constructor: db.Package, set: jest.fn() }
  db.Package.update.mockResolvedValue([1])
  db.Package.findOne.mockResolvedValue(record)
  const response = await webhook()
  expect(response.status).toBe(200)
  expect(db.Package.update).toHaveBeenCalledWith(expect.objectContaining({ info: repository }), expect.anything())
  expect(token.isDone()).toBe(true)
  expect(repo.isDone()).toBe(true)
})

test('invalid webhook signatures are rejected before reaching the application', async () => {
  db.Package.findOne.mockClear()
  const response = await webhook({ signature: 'sha256=' + '0'.repeat(64) })
  expect(response.status).toBe(400)
  expect(db.Package.findOne).not.toHaveBeenCalled()
})

test('an explicit WEBHOOK_PATH receives signed GitHub deliveries', async () => {
  const customServer = await startRunner({ WEBHOOK_PATH: '/custom-webhooks' })
  try {
    const response = await webhook({
      url: 'http://127.0.0.1:' + customServer.port + '/custom-webhooks',
      event: 'ping',
      payload: { zen: 'Keep packages current' }
    })
    expect(response.status).toBe(200)
  } finally {
    await customServer.stop()
  }
})
