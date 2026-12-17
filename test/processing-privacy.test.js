jest.mock('dockerode', () => jest.fn(() => ({ ping: jest.fn() })))
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }))

const Sequelize = require('sequelize')
const Docker = require('dockerode')
const { Octokit } = require('@octokit/rest')
const { parsePackageRequest } = require('../lib/process')
const { publicPackageWhere, markExistingPrivate, savePublicMetadata } = require('../lib/package-visibility')

const sequelize = new Sequelize(process.env.POSTGRESQL_SERVER || 'postgres://localhost:5432/spr', {
  logging: false,
  define: { tableName: 'privacy_test_' + process.pid + '_' + Date.now() }
})
const Package = require('../models/package')(sequelize, Sequelize.DataTypes)
const info = { id: 42, full_name: 'sample/library', private: false }

beforeAll(async () => { await Package.sync() })
afterAll(async () => {
  await Package.drop()
  await sequelize.close()
})

test('a privacy webhook wins against an older public response during processing', async () => {
  const pkg = await Package.create({ github_id: 42, info, error: 'prior failure' })
  const get = async () => {
    await markExistingPrivate(Package, { id: 42, private: true })
    return { data: { ...info, description: 'stale response' } }
  }
  Octokit.mockImplementation(() => ({ repos: { get } }))
  await parsePackageRequest({}, pkg)
  await pkg.reload()
  expect(pkg.info).toEqual({ ...info, private: true })
  expect(pkg.processing).toBe(false)
  expect(pkg.error).toBe('prior failure')
  expect(Docker.mock.results[0].value.ping).not.toHaveBeenCalled()
  expect(await Package.count({ where: publicPackageWhere() })).toBe(0)
})

test('reopening a private row requires fresh confirmation for the original ID', async () => {
  const metadata = { ...info, id: 43 }
  const pkg = await Package.create({ github_id: 43, info: { ...metadata, private: true } })
  const get = jest.fn().mockResolvedValueOnce({ data: info }).mockResolvedValueOnce({ data: metadata })
  const client = { rest: { repos: { get } } }
  expect(await savePublicMetadata(pkg, metadata, client)).toBe(false)
  expect((await pkg.reload()).info.private).toBe(true)
  expect(await savePublicMetadata(pkg, metadata, client)).toBe(true)
  expect(pkg.changed('info')).toBe(false)
  await markExistingPrivate(Package, { id: 43 })
  pkg.topics = ['swift']
  await pkg.save()
  expect((await pkg.reload()).info.private).toBe(true)
})
