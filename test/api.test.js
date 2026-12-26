jest.mock('../lib/initialize-database', () => jest.fn().mockResolvedValue({ backupTable: null }))
jest.mock('../models', () => ({}))

const express = require('express')
const { once } = require('events')
const Sequelize = require('sequelize')
const fs = require('fs')
const path = require('path')
const apicache = require('apicache')
const jsonCache = require('../lib/json-cache')
const createGenerationStore = require('../lib/json-cache-generation')
const { installPackageInvalidation } = createGenerationStore
const registerApp = require('..')
const db = require('../models')
const { savePublicMetadata, markExistingPrivate, skippedError } = require('../lib/package-visibility')

const databaseUrl = process.env.POSTGRESQL_SERVER || 'postgres://localhost:5432/spr'
const sequelize = new Sequelize(databaseUrl, {
  logging: false,
  define: { tableName: 'api_test_' + process.pid + '_' + Date.now() }
})
const Package = require('../models/package')(sequelize, Sequelize.DataTypes)
const JsonCacheGeneration = require('../models/json-cache-generation')(sequelize, Sequelize.DataTypes, {
  tableName: Package.getTableName() + '_generation'
})
const generationStore = createGenerationStore(JsonCacheGeneration)
jsonCache.setGenerationStore(generationStore)
Object.assign(db, { sequelize, Sequelize, Package, JsonCacheGeneration })

const app = {
  log: { info: jest.fn() },
  on: jest.fn(),
  auth: jest.fn().mockResolvedValue({ rest: { apps: { getAuthenticated: async () => ({ data: { name: 'Registry' } }) } } })
}
let server
let count
let findAll

function record (fullName, metadata = {}, fields = {}) {
  const [owner, name] = fullName.split('/')
  return {
    info: {
      full_name: fullName,
      name,
      owner: { login: owner },
      private: false,
      description: 'Markdown parser',
      stargazers_count: 100,
      pushed_at: '2025-01-01T00:00:00Z',
      git_url: 'git://github.com/' + fullName + '.git',
      ...metadata
    },
    processing: false,
    topics: ['markdown'],
    latest_release: { tag_name: '1.0.0', body: '<p>Release</p>', created_at: '2025-01-01T00:00:00Z' },
    description: { name, tools_version: '5.9', targets: [], products: [] },
    ...fields
  }
}

beforeAll(async () => {
  await JsonCacheGeneration.sync()
  await Package.sync()
  await installPackageInvalidation(db)
  const router = express()
  await registerApp(app, { getRouter: () => router })
  router.use((err, req, res, next) => res.status(500).json({ error: err.message }))
  server = router.listen(0, '127.0.0.1')
  await once(server, 'listening')
  count = jest.spyOn(Package, 'count')
  findAll = jest.spyOn(Package, 'findAll')
})

beforeEach(async () => {
  jsonCache.setGenerationStore(generationStore)
  await Package.truncate({ restartIdentity: true })
  await Package.bulkCreate([
    record('docs/markdown', {}, { github_id: 42 }),
    record('docs/renderer', { stargazers_count: 300 }, { topics: ['markdown', 'swiftui'] }),
    record('docs/beta', { stargazers_count: 700 }),
    record('docs/busy', {}, { processing: true }),
    record('docs/failed', {}, { error: 'Docker unavailable' }),
    record('private/secret', { private: true }),
    record('AIROVO/RVA'),
    record('docs/skipped', {}, { error: skippedError })
  ])
  jest.clearAllMocks()
})

afterAll(async () => {
  apicache.getIndex().all.forEach(key => apicache.clear(key))
  if (server) await new Promise(resolve => server.close(resolve))
  await Package.drop()
  await JsonCacheGeneration.drop()
  await sequelize.close()
})

function request (path, options) {
  return global.fetch('http://127.0.0.1:' + server.address().port + path, options)
}

async function search (term = '') {
  const response = await request('/search.json?' + new URLSearchParams({ term }))
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toMatch(/^application\/json/)
  return (await response.json()).map(pkg => pkg.info.full_name)
}

test.each([
  '/search.json?term=markdown', '/all.json', '/docs.json', '/docs/markdown.json',
  '/collection.json', '/docs/collection.json'
])('%s bypasses GitHub, package counts and sessions on cold and repeated requests', async path => {
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request(path)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/^application\/json/)
    expect(response.headers.has('set-cookie')).toBe(false)
    const data = await response.json()
    if (path.endsWith('/collection.json')) expect(data.formatVersion).toBe('1.0')
    else if (path === '/docs/markdown.json') expect(data.info.full_name).toBe('docs/markdown')
    else expect(Array.isArray(data)).toBe(true)
  }
  expect(app.auth).not.toHaveBeenCalled()
  expect(count).not.toHaveBeenCalled()
  if (path.includes('collection.json') || path.startsWith('/search.json') || path === '/all.json') {
    expect(findAll).toHaveBeenCalledTimes(1)
  }
})

test.each([
  ['v1.2', '1.2.0'],
  ['v1.2.3-beta.1+build.7', '1.2.3-beta.1+build.7']
])('collections normalize SwiftPM tag %s as version %s', async (tag, version) => {
  await Package.update({ latest_release: { tag_name: tag, body: '', created_at: '2025-01-01T00:00:00Z' } }, {
    where: { github_id: 42 }
  })
  const response = await request('/docs/collection.json')
  expect(response.status).toBe(200)
  const collection = await response.json()
  const pkg = collection.packages.find(pkg => pkg.url === 'https://github.com/docs/markdown.git')
  expect(pkg.versions[0].version).toBe(version)
})

test.each([
  ['markdown', ['docs/beta', 'docs/renderer', 'docs/markdown']],
  ['"Markdown parser" -beta', ['docs/renderer', 'docs/markdown']],
  ['markdown stars:>200 -beta after:2024-01-01 topic:swiftui', ['docs/renderer']],
  ['(topic:swiftui OR stars:>500) -beta', ['docs/renderer']],
  ['markdown error:yes', ['docs/failed']],
  ['markdown processing:true', ['docs/busy']],
  ['markdown processing:any error:yes', ['docs/failed']],
  ['nonexistent', []],
  ['', ['docs/beta', 'docs/renderer', 'docs/markdown']]
])('JSON search supports %s and preserves public visibility', async (term, expected) => {
  expect(await search(term)).toEqual(expected)
})

test('query strings have separate cache entries and repeated topic filters work', async () => {
  expect(await search('markdown')).toHaveLength(3)
  const response = await request('/search.json?term=markdown&topic=markdown&topic=swiftui')
  expect((await response.json()).map(pkg => pkg.info.full_name)).toEqual(['docs/renderer'])
  expect(await search('nonexistent')).toEqual([])
  expect(await search('markdown')).toHaveLength(3)
  expect(findAll).toHaveBeenCalledTimes(3)
})

test('HTML search retains its page setup and matches JSON search ordering', async () => {
  const names = await search('markdown -beta')
  const response = await request('/search?term=markdown%20-beta')
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toMatch(/^text\/html/)
  const html = await response.text()
  expect(html.indexOf('href="/' + names[0] + '"')).toBeLessThan(html.indexOf('href="/' + names[1] + '"'))
  expect(app.auth).toHaveBeenCalledTimes(1)
  expect(count).toHaveBeenCalledTimes(1)
})

test('HTML and JSON default to 50 results, with stable ties and no next link on a full last page', async () => {
  // Together with the three visible fixtures this makes exactly two pages.
  const names = Array.from({ length: 97 }, (_, i) => 'org' + i + '/kit')
  await Package.bulkCreate(names.map(name => record(name)))
  const expected = ['docs/beta', 'docs/renderer', 'docs/markdown', ...names]
  findAll.mockClear()

  const first = await request('/search.json')
  expect(first.headers.get('x-page')).toBe('1')
  expect(first.headers.get('x-per-page')).toBe('50')
  expect(first.headers.get('link')).toBe('</search.json?page=2&per_page=50>; rel="next"')
  const rows = await first.json()
  expect(rows.map(pkg => pkg.info.full_name)).toEqual(expected.slice(0, 50))
  const last = await request('/search.json?page=2&per_page=50')
  expect(last.headers.get('link')).toBe('</search.json?page=1&per_page=50>; rel="prev"')
  expect((await last.json()).map(pkg => pkg.info.full_name)).toEqual(expected.slice(50))
  expect(findAll.mock.calls.map(([{ limit, offset }]) => [limit, offset])).toEqual([[51, 0], [51, 50]])
  expect(count).not.toHaveBeenCalled()

  const html = await (await request('/search')).text()
  expect(html.match(/<tbody>[\s\S]*?<\/tbody>/)[0].match(/<tr>/g)).toHaveLength(50)
  expect(html).toContain('rel="next" href="/search?page=2&amp;per_page=50"')
  expect(html).not.toContain('rel="prev"')
  const second = await (await request('/search?page=2')).text()
  expect(second).toContain('rel="prev" href="/search?page=1&amp;per_page=50"')
  expect(second).not.toContain('rel="next"')
  expect(second).not.toContain('href="/' + expected[49] + '"')
  expect(second).toContain('href="/' + expected[50] + '"')
})

test('page links preserve the search expression, repeated topics and page size, including on cache hits', async () => {
  const names = ['one/lib', 'two/lib', 'three/lib', 'four/lib', 'five/lib']
  await Package.bulkCreate(names.map(name => record(name, {}, { topics: ['swiftui', 'extra'] })))
  const filters = '?term=markdown+-beta&topic=swiftui&topic=extra'
  const url = page => filters + '&page=' + page + '&per_page=2'
  const links = '</search.json' + url(1) + '>; rel="prev", </search.json' + url(3) + '>; rel="next"'
  findAll.mockClear()
  for (let i = 0; i < 2; i++) {
    const response = await request('/search.json' + url(2))
    expect(response.headers.get('link')).toBe(links)
    expect(response.headers.get('x-page')).toBe('2')
    expect(response.headers.get('x-per-page')).toBe('2')
    expect((await response.json()).map(row => row.info.full_name)).toEqual(names.slice(2, 4))
  }
  expect(findAll).toHaveBeenCalledTimes(1)
  const html = await (await request('/search' + url(2))).text()
  expect(html.match(/aria-label="Search result pages"/g)).toHaveLength(1)
  expect(html.indexOf('aria-label="Search result pages"')).toBeGreaterThan(html.indexOf('</table>'))
  expect(html).toContain('href="/search' + url(1).replaceAll('&', '&amp;') + '"')
  expect(html).toContain('href="/search' + url(3).replaceAll('&', '&amp;') + '"')
  expect(html).toContain('href="/three/lib"')
  expect(html).toContain('href="/four/lib"')
  expect(html).not.toContain('href="/five/lib"')
  const last = await request('/search.json' + url(3))
  expect(last.headers.get('link')).toBe('</search.json' + url(2) + '>; rel="prev"')
  expect((await last.json()).map(row => row.info.full_name)).toEqual(['five/lib'])
  expect(await (await request('/search.json' + url(4))).json()).toEqual([])
  const empty = await (await request('/search' + url(4))).text()
  expect(empty).toContain('Return to the first page')
  expect(empty.indexOf('rel="prev"')).toBeGreaterThan(empty.indexOf('Return to the first page'))
  expect(empty).not.toContain('rel="next"')
})

test.each([
  ['memory', 16, 1],
  ['disk', 1024 * 1024, 0]
])('JSON pages cached in %s revalidate when only the next link changes', async (_, size, memoryEntries) => {
  const readme = 'x'.repeat(size)
  await Package.bulkCreate([
    record('first/large', { stargazers_count: 200 }, { readme, topics: ['large'] }),
    record('last/large', {}, { topics: ['large'] })
  ])
  const path = '/search.json?topic=large&per_page=1'
  findAll.mockClear()
  const first = await request(path)
  const etag = first.headers.get('etag')
  expect(etag).toBeTruthy()
  expect(first.headers.has('last-modified')).toBe(false)
  expect(first.headers.get('link')).toBe('</search.json?topic=large&page=2&per_page=1>; rel="next"')
  const rows = await first.json()
  expect(rows).toHaveLength(1)
  expect(rows[0].readme).toBe(readme)

  // Without an explicit cache policy, fetch adds no-cache and forces a 200.
  const revalidate = () => request(path, { headers: { 'If-None-Match': etag, 'Cache-Control': 'max-age=0' } })
  const cached = await revalidate()
  expect(cached.status).toBe(304)
  expect(cached.headers.get('link')).toBe(first.headers.get('link'))
  expect(jsonCache.stats().memoryEntries).toBe(memoryEntries)
  expect(findAll).toHaveBeenCalledTimes(1)

  await Package.destroy({ where: { 'info.full_name': 'last/large' } })
  const updated = await revalidate()
  expect(updated.status).toBe(200)
  expect(updated.headers.get('etag')).not.toBe(etag)
  expect(updated.headers.has('link')).toBe(false)
  expect(await updated.json()).toEqual(rows)
  expect(findAll).toHaveBeenCalledTimes(2)
})

test.each(['page=0', 'page=-1', 'page=1.5', 'page=1&page=2', 'page=9007199254740991', 'per_page=0', 'per_page=101', 'per_page=2x'])('rejects invalid pagination before searching (%s)', async query => {
  const json = await request('/search.json?' + query)
  expect(json.status).toBe(400)
  expect(await json.json()).toMatchObject({ error: expect.stringContaining('page') })
  const html = await request('/search?' + query)
  expect(html.status).toBe(400)
  expect(await html.text()).toContain('page')
  expect(findAll).not.toHaveBeenCalled()
})

test('database errors reach error handling and are not cached', async () => {
  findAll.mockRejectedValueOnce(new Error('Database unavailable'))
  const response = await request('/search.json?term=markdown')
  expect(response.status).toBe(500)
  expect(await response.json()).toEqual({ error: 'Database unavailable' })
  expect(await search('markdown')).toHaveLength(3)
  expect(findAll).toHaveBeenCalledTimes(2)
  expect(app.auth).not.toHaveBeenCalled()
})

test('committed additions, updates, privacy changes and deletions invalidate cached searches', async () => {
  expect(await search('newtopic')).toEqual([])
  const [pkg] = await Package.findOrCreate({
    where: { github_id: 99 },
    defaults: record('new/library', { id: 99, description: 'newtopic' })
  })
  expect(await search('newtopic')).toEqual(['new/library'])
  expect(await search('updatedtopic')).toEqual([])
  await savePublicMetadata(pkg, { ...pkg.info, description: 'updatedtopic' })
  expect(await search('newtopic')).toEqual([])
  expect(await search('updatedtopic')).toEqual(['new/library'])
  await markExistingPrivate(Package, { id: 99 })
  expect(await search('updatedtopic')).toEqual([])
  await Package.update({ info: { ...pkg.info, private: false } }, { where: { id: pkg.id } })
  expect(await search('updatedtopic')).toEqual(['new/library'])
  await pkg.destroy()
  expect(await search('updatedtopic')).toEqual([])
})

test('processing completion and bulk writes invalidate aggregate and search responses', async () => {
  const path = '/all.json'
  const initial = await (await request(path)).json()
  expect(initial.map(pkg => pkg.info.full_name)).not.toContain('docs/busy')
  expect(await search('markdown')).not.toContain('docs/busy')
  const pkg = await Package.findOne({ where: { 'info.full_name': 'docs/busy' } })
  pkg.processing = false
  await pkg.save()
  expect((await (await request(path)).json()).map(pkg => pkg.info.full_name)).toContain('docs/busy')
  expect(await search('markdown')).toContain('docs/busy')
  await Package.bulkCreate([record('extra/markdown')])
  expect(await search('markdown')).toContain('extra/markdown')
  await Package.destroy({ where: { 'info.full_name': 'extra/markdown' } })
  expect(await search('markdown')).not.toContain('extra/markdown')
})

test('all.json exports multiple batches to disk without entering the memory cache', async () => {
  await Package.bulkCreate(Array.from({ length: 205 }, (_, index) => record('batch/library' + index, {}, { readme: 'x'.repeat(8192) })))
  findAll.mockClear()
  const response = await request('/all.json')
  expect(response.headers.get('cache-control')).toBe('no-cache')
  const rows = await response.json()
  expect(rows).toHaveLength(209)
  expect(new Set(rows.map(row => row.id)).size).toBe(209)
  expect(rows.filter(row => row.info.full_name.startsWith('batch/'))).toHaveLength(205)
  expect(rows.some(row => row.info.private || row.info.full_name === 'AIROVO/RVA')).toBe(false)
  expect(findAll).toHaveBeenCalledTimes(3)
  expect(findAll.mock.calls.every(([options]) => options.limit === 100 && options.raw)).toBe(true)
  expect(jsonCache.stats()).toEqual({ memoryBytes: 0, memoryEntries: 0 })
  const repeated = await request('/all.json?ignored=query')
  expect((await repeated.json()).map(row => row.id)).toEqual(rows.map(row => row.id))
  expect(findAll).toHaveBeenCalledTimes(3)
})

test.each([false, true])('transactional updates invalidate after commit only (rollback: %s)', async rollback => {
  expect(await search('markdown')).toHaveLength(3)
  const transaction = await sequelize.transaction()
  try {
    await Package.update({ error: 'failed' }, { where: {}, transaction })
    expect(await search('markdown')).toHaveLength(3)
    expect(findAll).toHaveBeenCalledTimes(1)
    if (rollback) await transaction.rollback()
    else await transaction.commit()
    expect(await search('markdown')).toHaveLength(rollback ? 3 : 0)
    expect(findAll).toHaveBeenCalledTimes(rollback ? 1 : 2)
  } finally {
    if (!transaction.finished) await transaction.rollback()
  }
})

test('findOrCreate invalidates after the outer transaction commits', async () => {
  expect(await search('newtopic')).toEqual([])
  await sequelize.transaction(async transaction => {
    await Package.findOrCreate({
      where: { github_id: 99 },
      defaults: record('new/library', { description: 'newtopic' }),
      transaction
    })
    expect(await search('newtopic')).toEqual([])
  })
  expect(await search('newtopic')).toEqual(['new/library'])
})

test('a private update invalidates durable responses despite cache disk failure and restart', async () => {
  expect(await search('markdown')).toContain('docs/markdown')
  const previous = await generationStore.read()
  const folder = path.join(jsonCache.directory, previous)
  const rm = fs.promises.rm.bind(fs.promises)
  jest.spyOn(console, 'error').mockImplementation(() => {})
  const remove = jest.spyOn(fs.promises, 'rm').mockImplementation((filename, ...args) => {
    if (filename === folder) return Promise.reject(Object.assign(new Error('Disk unavailable'), { code: 'EACCES' }))
    return rm(filename, ...args)
  })
  try {
    await markExistingPrivate(Package, { id: 42 })
    expect(await generationStore.read()).not.toBe(previous)
    expect(await fs.promises.readdir(folder)).toHaveLength(1)
    remove.mockRestore()
    const restarted = jsonCache.createJsonCache({
      directory: jsonCache.directory,
      generationStore: createGenerationStore(JsonCacheGeneration)
    })
    const response = { type: jest.fn(), set: jest.fn(), send: jest.fn() }
    await restarted.send({ originalUrl: '/search.json?term=markdown' }, response, {
      key: 'paged:/search.json?term=markdown&page=1&per_page=50',
      ttl: 5 * 60 * 1000,
      generate: async () => JSON.stringify(await Package.findAll({ where: { 'info.private': false } }))
    })
    expect(JSON.parse(response.send.mock.calls[0][0]).map(pkg => pkg.info.full_name)).not.toContain('docs/markdown')
    expect(await search('markdown')).not.toContain('docs/markdown')
  } finally {
    remove.mockRestore()
    console.error.mockRestore()
  }
})

test('zero-row writes and untracked private events keep cached responses and the generation', async () => {
  expect(await search('markdown')).toHaveLength(3)
  const exported = await (await request('/all.json')).json()
  const generation = await generationStore.read()
  const stats = jsonCache.stats()
  await markExistingPrivate(Package, { id: 999999 })
  expect(await Package.update({ processing: false }, { where: { id: -1 } })).toEqual([0])
  expect(await Package.destroy({ where: { id: -1 } })).toBe(0)
  expect(await generationStore.read()).toBe(generation)
  expect(jsonCache.stats()).toEqual(stats)
  expect(await search('markdown')).toHaveLength(3)
  expect(await (await request('/all.json')).json()).toEqual(exported)
  expect(findAll).toHaveBeenCalledTimes(2)
})

test('a failed generation update rolls back an autocommitted package privacy change', async () => {
  expect(await search('markdown')).toContain('docs/markdown')
  const generation = await generationStore.read()
  const blocker = await sequelize.transaction()
  const writer = new Sequelize(databaseUrl, {
    logging: false,
    define: { tableName: Package.getTableName() }
  })
  writer.addHook('afterConnect', connection => connection.query("SET lock_timeout = '100ms'"))
  const OtherPackage = require('../models/package')(writer, Sequelize.DataTypes)
  try {
    await JsonCacheGeneration.update({ value: generation }, { where: { id: 1 }, transaction: blocker })
    await expect(OtherPackage.update({
      info: sequelize.literal('"info" || \'{"private": true}\'::jsonb')
    }, { where: { github_id: 42 } })).rejects.toMatchObject({ original: { code: '55P03' } })
    await blocker.rollback()
    expect((await Package.findOne({ where: { github_id: 42 } })).info.private).toBe(false)
    expect(await generationStore.read()).toBe(generation)
    expect(await search('markdown')).toContain('docs/markdown')
    await markExistingPrivate(Package, { id: 42 })
    expect(await generationStore.read()).not.toBe(generation)
    expect(await search('markdown')).not.toContain('docs/markdown')
  } finally {
    if (!blocker.finished) await blocker.rollback()
    await writer.close()
  }
})

test('export validation cancels a blocked SQL statement and returns a clean connection to the pool', async () => {
  const reader = new Sequelize(databaseUrl, { logging: false, pool: { max: 1 } })
  const Generation = require('../models/json-cache-generation')(reader, Sequelize.DataTypes, {
    tableName: JsonCacheGeneration.getTableName()
  })
  const store = createGenerationStore(Generation)
  const blocker = await sequelize.transaction()
  let timer
  try {
    const settings = "SELECT pg_backend_pid() AS pid, current_setting('statement_timeout') AS timeout"
    const [before] = await reader.query(settings)
    const table = sequelize.getQueryInterface().queryGenerator.quoteTable(JsonCacheGeneration.getTableName())
    await sequelize.query('LOCK TABLE ' + table + ' IN ACCESS EXCLUSIVE MODE', { transaction: blocker })
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Validation is still waiting on the table lock')), 2000)
    })
    const validation = store.read({ deadline: Date.now() + 250 })
    await expect(Promise.race([validation, timeout])).rejects.toMatchObject({ original: { code: '57014' } })
    const [after] = await reader.query(settings)
    expect(after).toEqual(before)
  } finally {
    clearTimeout(timer)
    await blocker.rollback()
    await reader.close()
  }
})

test('HEAD /all.json returns immediately without generating an export', async () => {
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/all.json', { method: 'HEAD' })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toMatch(/^application\/json/)
  expect(await response.text()).toBe('')
  expect(findAll).not.toHaveBeenCalled()
  expect(app.auth).not.toHaveBeenCalled()
})

test('cold and concurrent downloads receive package rows before the final database batch', async () => {
  await Package.bulkCreate(Array.from({ length: 100 }, (_, i) => record('export/pkg' + i)))
  const query = findAll.getMockImplementation()
  const lastBatch = Promise.withResolvers()
  const blocked = Promise.withResolvers()
  findAll.mockImplementationOnce(query).mockImplementationOnce(async options => {
    blocked.resolve()
    await lastBatch.promise
    return query.call(Package, options)
  })

  async function download () {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/all.json', {
      signal: AbortSignal.timeout(3000)
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('x-accel-buffering')).toBe('no')
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let prefix = ''
    while (!prefix.includes('docs/markdown')) {
      const { done, value } = await reader.read()
      expect(done).toBe(false)
      prefix += value
    }
    return async () => {
      let text = prefix
      while (true) {
        const { done, value } = await reader.read()
        if (done) return JSON.parse(text)
        text += value
      }
    }
  }

  let first, second
  try {
    first = await download()
    await blocked.promise
    second = await download()
    expect(findAll).toHaveBeenCalledTimes(2)
  } finally {
    lastBatch.resolve()
  }
  const rows = await first()
  expect(rows).toHaveLength(104)
  expect(await second()).toEqual(rows)
  expect(await (await request('/all.json')).json()).toEqual(rows)
  expect(findAll).toHaveBeenCalledTimes(2)
})
