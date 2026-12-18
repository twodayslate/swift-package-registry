jest.mock('../lib/initialize-database', () => jest.fn().mockResolvedValue({ backupTable: null }))
jest.mock('../lib/duplicate-packages', () => jest.fn().mockResolvedValue([]))
jest.mock('../models', () => ({
  sequelize: { authenticate: jest.fn(), col: require('sequelize').col },
  Sequelize: require('sequelize'),
  Package: {
    count: jest.fn(),
    findAll: jest.fn().mockResolvedValue([]),
    destroy: jest.fn().mockResolvedValue(0),
    update: jest.fn().mockResolvedValue([0])
  }
}))
jest.mock('../lib/oauth', () => app => app.use((req, res, next) => {
  req.user = { isMod: true, isAdmin: true }
  req.session.modToken = 'test'
  next()
}))

const express = require('express')
const { once } = require('events')
const registerApp = require('..')
const { Package } = require('../models')

let server
beforeAll(async () => {
  const router = express()
  const app = {
    log: { info: jest.fn() },
    on: jest.fn(),
    auth: async () => ({ rest: { apps: { getAuthenticated: async () => ({ data: {} }) } } })
  }
  await registerApp(app, { getRouter: () => router })
  server = router.listen(0, '127.0.0.1')
  await once(server, 'listening')
})

afterAll(() => server.close())

const ids = Array.from({ length: 15000 }, (_, i) => i + 1)
function submit (path) {
  return global.fetch('http://127.0.0.1:' + server.address().port + path, {
    method: 'POST',
    body: new URLSearchParams({ token: 'test', ids: ids.join(',') }),
    redirect: 'manual'
  })
}

test.each([['/mod/process', 'findAll'], ['/mod/delete', 'destroy']])('%s accepts a selection over 100 KB', async (path, method) => {
  const response = await submit(path)
  expect(response.status).toBe(302)
  expect(response.headers.get('location')).toBe('/mod')
  expect(Package[method]).toHaveBeenCalledWith(expect.objectContaining({ where: { id: ids } }))
})

test('other forms retain the default body size limit', async () => {
  const response = await submit('/add')
  expect(response.status).toBe(413)
})

test.each(['/mod', '/mod/processing', '/mod/duplicates'])('%s renders moderation tabs before the GitHub package route', async path => {
  const response = await global.fetch('http://127.0.0.1:' + server.address().port + path)
  expect(response.status).toBe(200)
  const html = await response.text()
  expect(html).toContain('aria-label="Package moderation"')
  expect(html).toContain('href="' + path + '" aria-current="page"')
  expect(html).toContain('form action="' + path + '" method="GET"')
})
