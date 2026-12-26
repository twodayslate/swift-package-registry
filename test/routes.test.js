jest.mock('../lib/initialize-database', () => jest.fn().mockResolvedValue({ backupTable: null }))
jest.mock('../lib/process', () => ({
  parsePackageContext: jest.fn().mockResolvedValue(),
  parsePackageRequest: jest.fn().mockResolvedValue()
}))
jest.mock('../models', () => {
  const Sequelize = require('sequelize')
  return {
    Sequelize,
    sequelize: {
      authenticate: jest.fn(),
      cast: Sequelize.cast,
      json: Sequelize.json,
      col: Sequelize.col,
      fn: Sequelize.fn,
      where: Sequelize.where,
      query: jest.fn(),
      getQueryInterface: () => ({ queryGenerator: { quoteTable: () => '"Packages"' } })
    },
    Package: {
      count: jest.fn(),
      findAll: jest.fn(),
      findOne: jest.fn(),
      findByPk: jest.fn(),
      findOrCreate: jest.fn(),
      update: jest.fn(),
      destroy: jest.fn(),
      getTableName: () => 'Packages'
    },
    User: { findOrCreate: jest.fn() }
  }
})

const express = require('express')
const http = require('http')
const net = require('net')
const { once } = require('events')
const { createHmac } = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const nock = require('nock').default
const apicache = require('apicache')
const db = require('../models')
const start = require('../app')
const { parsePackageRequest } = require('../lib/process')
const { whenIdle } = require('../lib/add-queue')

jest.setTimeout(10000)

const info = {
  id: 42,
  name: 'repo',
  full_name: 'owner/repo',
  private: false,
  description: 'Route fixture package',
  owner: { login: 'owner' },
  html_url: 'https://github.com/owner/repo',
  git_url: 'git://github.com/owner/repo.git',
  clone_url: 'https://github.com/owner/repo.git',
  default_branch: 'main',
  stargazers_count: 100
}
const secret = 'route-test-secret'
const routes = [
  { method: 'GET', route: '/', text: 'Popular Swift Packages' },
  { method: 'GET', route: '/about', text: 'Rendered registry README' },
  { method: 'GET', route: '/add', text: 'Add a Swift package' },
  { method: 'GET', route: '/all', text: 'All Swift Packages' },
  { method: 'GET', route: '/search', url: '/search?term=swift', text: 'Route fixture package' },
  { method: 'GET', route: '/:owner', url: '/owner', text: 'owner&#39;s Packages' },
  { method: 'GET', route: '/:owner/:repo', url: '/owner/repo', text: 'View Package' },
  { method: 'GET', route: '/login', text: 'Sign in with GitHub' },
  { method: 'GET', route: '/logout', auth: true, location: '/' },
  { method: 'GET', route: '/auth/github/login', location: 'https://github.com/login/oauth/authorize?' },
  { method: 'GET', route: '/auth/github/callback', url: '/auth/github/callback?code=route-code', location: '/' },
  { method: 'GET', route: '/whoami', json: { name: 'Swift Package Registry', process: { version: process.version } } },
  { method: 'GET', route: '/mod', auth: true, text: 'Process Selected' },
  { method: 'GET', route: '/mod/processing', auth: true, text: 'Processing Swift Packages' },
  { method: 'GET', route: '/mod/duplicates', auth: true, text: 'Duplicate group 1 (2 records)' },
  { method: 'GET', route: '/mod/cache/performance', auth: true, json: expect.any(Array) },
  { method: 'GET', route: '/mod/cache/index', auth: true, json: { all: [], groups: {} } },
  { method: 'GET', route: '/all.json', json: [{ info }] },
  { method: 'GET', route: '/search.json', url: '/search.json?term=swift', json: [{ info }] },
  { method: 'GET', route: '/:owner.json', url: '/owner.json', json: [{ info }] },
  { method: 'GET', route: '/:owner/:repo.json', url: '/owner/repo.json', json: { info } },
  { method: 'GET', route: '/collection.json', json: { formatVersion: '1.0', packages: [{ url: info.clone_url }] } },
  { method: 'GET', route: '/:owner/collection.json', url: '/owner/collection.json', json: { formatVersion: '1.0', packages: [{ url: info.clone_url }] } },
  { method: 'POST', route: '/add', form: { url: info.html_url }, location: 'owner/repo', effect: 'process' },
  { method: 'POST', route: '/delete/:id', url: '/delete/1', auth: true, location: '/', effect: 'delete' },
  { method: 'POST', route: '/mod/process', auth: true, form: { ids: '1' }, location: '/mod', effect: 'process' },
  { method: 'POST', route: '/mod/delete', auth: true, form: { ids: '1' }, location: '/mod', effect: 'bulk-delete' },
  { method: 'GET', route: '/ping', native: true, text: 'PONG' },
  { method: 'POST', route: '/', native: true, webhook: true }
]

// Read the actual Express registration tree, including the nested JSON router.
// Adding a route must add a successful HTTP example above, not just update a count.
function registeredRoutes (stack) {
  return stack.flatMap(layer => {
    if (layer.route) {
      return [layer.route.path].flat().flatMap(route => Object.keys(layer.route.methods)
        .map(method => method.toUpperCase() + ' ' + route))
    }
    return layer.handle.stack ? registeredRoutes(layer.handle.stack) : []
  })
}

describe.each(['standalone', 'passenger'])('%s HTTP route coverage', mode => {
  let server
  let address
  let directory
  let application
  let cookie
  let record
  let errors

  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'spr-routes-'))
    fs.writeFileSync(path.join(directory, '.env'), '')
    nock.disableNetConnect()
    nock.enableNetConnect(/^(127\.0\.0\.1|localhost)(:|$)/)
    nock('https://api.github.com').persist()
      .get('/app').reply(200, { name: 'Swift Package Registry', html_url: 'https://github.com/apps/registry', owner: { id: 1 } })
      .get('/user').reply(200, { id: 123, login: 'route-admin' })
      .get('/repos/owner/repo').reply(200, info)
      .post('/markdown').reply(200, '<h2>Rendered registry README</h2>', { 'content-type': 'text/html' })
    nock('https://github.com').persist().post('/login/oauth/access_token')
      .reply(200, { access_token: 'route-oauth-token' })
    db.Package.sequelize = db.sequelize

    const portFinder = net.createServer().listen(0, '127.0.0.1')
    await once(portFinder, 'listening')
    const port = portFinder.address().port
    await new Promise(resolve => portFinder.close(resolve))
    address = mode === 'passenger'
      ? { socketPath: path.join(directory, 'server.sock') }
      : { hostname: '127.0.0.1', port }
    const init = jest.spyOn(express.application, 'init')
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue(directory)
    let listen
    try {
      if (mode === 'passenger') {
        global.PhusionPassenger = {}
        const originalListen = http.Server.prototype.listen
        listen = jest.spyOn(http.Server.prototype, 'listen').mockImplementation(function (...args) {
          return originalListen.call(this, address.socketPath, args[args.length - 1])
        })
      }
      server = await start({
        env: {
          NODE_ENV: 'production',
          APP_ID: '123',
          PRIVATE_KEY: fs.readFileSync(path.join(__dirname, 'fixtures/mock-cert.pem'), 'utf8'),
          HOST: '127.0.0.1',
          PORT: String(port),
          LOG_LEVEL: 'fatal',
          WEBHOOK_PATH: '/',
          WEBHOOK_PROXY_URL: '',
          WEBHOOK_SECRET: secret,
          UUID_NAMESPACE: '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
        }
      })
      application = init.mock.contexts[0]
    } finally {
      init.mockRestore()
      cwd.mockRestore()
      if (listen) listen.mockRestore()
      delete global.PhusionPassenger
    }
    // Catch errors even when a handler throws after sending a successful status.
    application.use((error, req, res, next) => {
      errors.push(error)
      if (!res.headersSent) res.status(500).end()
      else res.end()
    })
  })

  beforeEach(async () => {
    jest.clearAllMocks()
    errors = []
    apicache.getIndex().all.forEach(key => apicache.clear(key))
    record = {
      id: 1,
      github_id: '42',
      info,
      processing: false,
      error: null,
      description: { name: 'RouteFixture', tools_version: '5.9', targets: [], products: [] },
      tools_version: '5.9',
      topics: ['swift'],
      dependencies: { dependencies: [] },
      dump: {},
      readme: '<p>Route fixture README</p>',
      latest_release: { tag_name: '1.0.0', body: '<p>Release notes</p>', created_at: '2025-01-01T00:00:00Z' },
      set: jest.fn(),
      destroy: jest.fn().mockResolvedValue(),
      updatedAt: new Date('2025-01-01')
    }
    Object.defineProperty(record, 'constructor', { value: db.Package })
    db.Package.count.mockResolvedValue(1)
    db.Package.findAll.mockResolvedValue([record])
    db.Package.findOne.mockResolvedValue(record)
    db.Package.findByPk.mockResolvedValue(record)
    db.Package.findOrCreate.mockResolvedValue([record, false])
    db.Package.update.mockResolvedValue([1])
    db.Package.destroy.mockResolvedValue(1)
    db.sequelize.query.mockResolvedValue([1, 2].map(id => ({
      kind: 'github_id',
      value: '42',
      id,
      github_id: '42',
      full_name: info.full_name,
      private: false,
      processing: false,
      error: null,
      createdAt: new Date('2025-01-01'),
      updatedAt: new Date('2025-01-01')
    })))
    db.User.findOrCreate.mockResolvedValue([{ isMod: true, isAdmin: true, save: jest.fn() }, false])
    const login = await request('GET', '/auth/github/callback?code=route-code')
    expect(login.status).toBe(302)
    cookie = login.headers['set-cookie'][0].split(';')[0]
  })

  afterEach(async () => {
    await whenIdle()
    await new Promise(resolve => setImmediate(resolve))
    expect(errors).toEqual([])
  })

  afterAll(async () => {
    apicache.getIndex().all.forEach(key => apicache.clear(key))
    if (server) await server.stop()
    nock.cleanAll()
    nock.enableNetConnect()
    if (directory) fs.rmSync(directory, { recursive: true, force: true })
  })

  function request (method, url, { auth = false, body, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        ...address, method, path: url, headers: { ...(auth ? { cookie } : {}), ...headers }
      }, res => {
        let text = ''
        res.on('data', chunk => { text += chunk })
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
        res.on('error', reject)
      })
      req.on('error', reject)
      req.setTimeout(3000, () => req.destroy(new Error(method + ' ' + url + ' timed out')))
      req.end(body)
    })
  }

  test('every registered method and route has a successful HTTP test case', () => {
    expect([...new Set(registeredRoutes(application.router.stack))].sort())
      .toEqual(routes.filter(route => !route.native).map(({ method, route }) => method + ' ' + route).sort())
  })

  test.each([
    ['v1.2', '1.2.0'],
    ['v1.2.3-dev.1', '1.2.3-dev.1']
  ])('renders SwiftPM release and branch snippets with tag %s normalized to %s', async (tag, version) => {
    record.latest_release.tag_name = tag
    const response = await request('GET', '/owner/repo')
    expect(response.status).toBe(200)
    expect(response.text).toContain(`value=".package(url: &quot;${info.clone_url}&quot;, .upToNextMajor(from: &quot;${version}&quot;))"`)
    expect(response.text).toContain(`value=".package(url: &quot;${info.clone_url}&quot;, branch: &quot;${info.default_branch}&quot;)"`)
  })

  test.each([
    '/usr/src/package/Sources/gravity-lang',
    '/usr/src/package/Editor/StudioCore',
    './LocalPackage',
    'C:\\packages\\LocalPackage',
    'https://[invalid',
    undefined,
    null
  ])('the package page renders dependencies with URL %s without failing', async url => {
    record.dependencies.dependencies = [
      { name: 'Local<Package>', url, version: 'unspecified' },
      { name: 'RemotePackage', url: 'https://github.com/example/remote.git', version: '1.2.3' },
      { name: 'OtherHostPackage', url: 'https://example.com/other.git', version: '2.0.0' }
    ]

    const response = await request('GET', '/owner/repo')
    expect(response.status).toBe(200)
    const dependencies = response.text.split('<h3>Dependencies</h3>')[1].split('</ul>')[0]
    expect(dependencies).toContain('Local&lt;Package&gt;<span')
    expect(dependencies).toContain('href="/example/remote">RemotePackage</a>')
    expect(dependencies).toContain('OtherHostPackage')
    expect(dependencies.match(/<a /g)).toHaveLength(1)
    expect(dependencies).not.toContain('href="' + url + '"')
    expect(dependencies).toContain('unspecified')
    expect(dependencies).toContain('1.2.3')
    expect(dependencies).toContain('2.0.0')
  })

  test.each(routes)('$method $route works with valid inputs and permissions', async example => {
    const url = example.url || example.route
    const options = { auth: example.auth, headers: {} }
    if (example.form) {
      options.body = new URLSearchParams(example.form).toString()
      options.headers['content-type'] = 'application/x-www-form-urlencoded'
    }
    if (example.route.startsWith('/mod/') && example.method === 'POST') {
      const page = await request('GET', '/mod', { auth: true })
      expect(page.status).toBe(200)
      const token = page.text.match(/name="token" value="([^"]+)"/)[1]
      options.body = new URLSearchParams({ ...example.form, token }).toString()
    }
    if (example.webhook) {
      options.body = JSON.stringify({ zen: 'Keep packages current' })
      options.headers = {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-github-delivery': 'route-delivery',
        'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(options.body).digest('hex')
      }
    }
    const response = await request(example.method, url, options)
    expect(response.status).toBe(example.location ? 302 : 200)
    if (example.location) {
      if (example.route === '/auth/github/login') {
        const location = new URL(response.headers.location)
        expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize')
        expect(location.searchParams.get('redirect_uri')).toMatch(/\/auth\/github\/callback$/)
      } else expect(response.headers.location).toBe(example.location)
    } else if (example.json) {
      expect(response.headers['content-type']).toMatch(/^application\/json/)
      expect(JSON.parse(response.text)).toMatchObject(example.json)
    } else if (example.text) {
      expect(response.headers['content-type']).toMatch(example.native ? /^text\/plain/ : /^text\/html/)
      expect(response.text).toContain(example.text)
      if (!example.native && !['/about', '/add', '/login'].includes(example.route)) {
        expect(response.text).toContain('owner/repo')
      }
    }
    if (example.effect === 'process') {
      await whenIdle()
      expect(parsePackageRequest).toHaveBeenCalledWith(expect.anything(), record)
    }
    if (example.effect === 'delete') expect(record.destroy).toHaveBeenCalledTimes(1)
    if (example.effect === 'bulk-delete') expect(db.Package.destroy).toHaveBeenCalledWith(expect.objectContaining({ where: { id: [1] } }))
    if (example.method === 'GET' && !example.location) {
      const head = await request('HEAD', url, options)
      expect(head.status).toBe(200)
      expect(head.text).toBe('')
    }
  })

  test.each(routes.filter(route => route.auth && route.route !== '/logout'))('$method $route enforces access for anonymous requests', async example => {
    const response = await request(example.method, example.url || example.route, {
      body: example.method === 'POST' ? new URLSearchParams({ ids: '1', token: 'invalid' }).toString() : undefined,
      headers: { 'content-type': 'application/x-www-form-urlencoded' }
    })
    if (example.route === '/mod/delete') expect(response.status).toBe(403)
    else {
      expect(response.status).toBe(302)
      expect(response.headers.location).toBe('/')
    }
  })

  test('an unknown route returns 404', async () => {
    expect((await request('GET', '/missing/route/path')).status).toBe(404)
  })
})
