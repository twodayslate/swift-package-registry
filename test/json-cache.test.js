const fs = require('fs')
const path = require('path')
const express = require('express')
const { once } = require('events')
const { randomUUID } = require('crypto')
const { createJsonCache: factory } = require('../lib/json-cache')

let cache
let server
let generate
let options
let directory
let generationStore

function createJsonCache (options) {
  return factory({ generationStore, ...options })
}

beforeEach(async () => {
  directory = await fs.promises.mkdtemp(path.join(process.env.JSON_CACHE_DIR, 'cache-'))
  let generation = randomUUID()
  generationStore = {
    read: jest.fn(async () => generation),
    advance: jest.fn(async () => { generation = randomUUID(); return generation })
  }
  cache = createJsonCache({ directory, memoryBytes: 100, entryBytes: 50 })
  options = { ttl: 60000 }
  generate = jest.fn(async () => JSON.stringify({ value: 'fresh' }))
  const app = express()
  app.get('/{*path}', (req, res, next) => cache.send(req, res, { ...options, generate }).catch(next))
  app.use((err, req, res, next) => res.status(500).json({ error: err.message }))
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
})

afterEach(async () => {
  await new Promise(resolve => server.close(resolve))
  await fs.promises.rm(directory, { recursive: true, force: true })
  jest.restoreAllMocks()
})

function request (route = '/', method = 'GET') {
  return global.fetch('http://127.0.0.1:' + server.address().port + route, { method })
}

async function body (route = '/') {
  const response = await request(route)
  expect(response.status).toBe(200)
  return response.json()
}

test('memory serves small responses and a fresh cache instance reuses disk after restart', async () => {
  expect(await body()).toEqual({ value: 'fresh' })
  expect(await body()).toEqual({ value: 'fresh' })
  expect(cache.stats().memoryEntries).toBe(1)
  cache = createJsonCache({ directory })
  expect(await body()).toEqual({ value: 'fresh' })
  expect(generate).toHaveBeenCalledTimes(1)
})

test('large responses stream from disk without reading the whole file into memory', async () => {
  const value = 'x'.repeat(4096)
  generate.mockImplementation(async function * () {
    yield '['
    for (let i = 0; i < 64; i++) yield (i ? ',' : '') + JSON.stringify(value)
    yield ']'
  })
  const readFile = fs.promises.readFile.bind(fs.promises)
  jest.spyOn(fs.promises, 'readFile').mockImplementation((filename, ...args) => {
    if (filename.endsWith('.json')) throw new Error('Large JSON response was buffered')
    return readFile(filename, ...args)
  })
  expect(await body()).toEqual(Array(64).fill(value))
  expect(await body()).toHaveLength(64)
  expect(cache.stats()).toEqual({ memoryBytes: 0, memoryEntries: 0 })
  expect(generate).toHaveBeenCalledTimes(1)
})

test('memory has a byte budget and evicted responses remain available on disk', async () => {
  generate.mockResolvedValue(JSON.stringify('x'.repeat(38)))
  for (const route of ['/a', '/b', '/c']) await body(route)
  expect(cache.stats()).toEqual({ memoryBytes: 80, memoryEntries: 2 })
  await body('/a')
  expect(cache.stats()).toEqual({ memoryBytes: 80, memoryEntries: 2 })
  expect(generate).toHaveBeenCalledTimes(3)
})

test('expired files are regenerated instead of receiving a fresh TTL on restart', async () => {
  await body()
  const generation = await generationStore.read()
  const folder = path.join(directory, generation)
  const filename = (await fs.promises.readdir(folder)).find(name => name.endsWith('.json'))
  await fs.promises.utimes(path.join(folder, filename), new Date(0), new Date(0))
  cache = createJsonCache({ directory })
  generate.mockResolvedValue(JSON.stringify({ value: 'updated' }))
  expect(await body()).toEqual({ value: 'updated' })
  expect(generate).toHaveBeenCalledTimes(2)
})

test('invalidation reaches both memory and other instances sharing the disk directory', async () => {
  await body()
  const other = createJsonCache({ directory })
  await other.invalidate()
  generate.mockResolvedValue(JSON.stringify({ value: 'updated' }))
  expect(await body()).toEqual({ value: 'updated' })
  cache = createJsonCache({ directory })
  expect(await body()).toEqual({ value: 'updated' })
  expect(generate).toHaveBeenCalledTimes(2)
})

test('concurrent requests share one generation and never see partially written JSON', async () => {
  let release
  const blocked = new Promise(resolve => { release = resolve })
  let started
  const running = new Promise(resolve => { started = resolve })
  generate.mockImplementation(async function * () {
    yield '{"value":'
    started()
    await blocked
    yield '"fresh"}'
  })
  const first = body()
  await running
  const second = body()
  release()
  expect(await Promise.all([first, second])).toEqual([{ value: 'fresh' }, { value: 'fresh' }])
  expect(generate).toHaveBeenCalledTimes(1)
})

test('a build invalidated while running cannot restore an old response to disk', async () => {
  let release
  const blocked = new Promise(resolve => { release = resolve })
  let started
  const running = new Promise(resolve => { started = resolve })
  generate.mockImplementationOnce(async function * () {
    yield '{"value":'
    started()
    await blocked
    yield '"stale"}'
  })
  const response = body()
  await running
  await cache.invalidate()
  release()
  expect(await response).toEqual({ value: 'fresh' })
  expect(await body()).toEqual({ value: 'fresh' })
  expect(generate).toHaveBeenCalledTimes(2)
})

test('failed builds are not cached and temporary files are removed', async () => {
  generate.mockImplementationOnce(async function * () {
    yield '['
    throw new Error('Database unavailable')
  })
  expect((await request()).status).toBe(500)
  expect(await body()).toEqual({ value: 'fresh' })
  const generation = await generationStore.read()
  expect((await fs.promises.readdir(path.join(directory, generation))).every(name => name.endsWith('.json'))).toBe(true)
  expect(generate).toHaveBeenCalledTimes(2)
})

test('disk failures fall back to uncached generation and do not fail invalidation', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
  const filename = path.join(directory, 'blocked')
  await fs.promises.writeFile(filename, 'not a directory')
  cache = createJsonCache({ directory: filename })
  expect(await body()).toEqual({ value: 'fresh' })
  await expect(cache.invalidate()).resolves.toBeUndefined()
  expect(await body()).toEqual({ value: 'fresh' })
  expect(cache.stats()).toEqual({ memoryBytes: 0, memoryEntries: 0 })
  expect(generate).toHaveBeenCalledTimes(2)
})

test('HEAD responses can be served from disk without a response body', async () => {
  options.memory = false
  const response = await request('/', 'HEAD')
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('')
  expect(await body()).toEqual({ value: 'fresh' })
  expect(generate).toHaveBeenCalledTimes(1)
  expect(cache.stats().memoryBytes).toBe(0)
})

test('failed disk cleanup cannot preserve stale memory or disk responses in other workers or restarts', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
  await body()
  const writer = cache
  cache = createJsonCache({ directory })
  await body()
  const previous = await generationStore.read()
  const rm = fs.promises.rm.bind(fs.promises)
  jest.spyOn(fs.promises, 'rm').mockImplementation((filename, ...args) => {
    if (filename === path.join(directory, previous)) {
      return Promise.reject(Object.assign(new Error('Disk unavailable'), { code: 'EACCES' }))
    }
    return rm(filename, ...args)
  })
  generate.mockResolvedValue(JSON.stringify({ value: 'updated' }))
  await writer.invalidate()
  expect(await fs.promises.readdir(path.join(directory, previous))).toHaveLength(1)
  expect(await body()).toEqual({ value: 'updated' })
  cache = createJsonCache({ directory })
  expect(await body()).toEqual({ value: 'updated' })
  await writer.invalidate()
  expect(generationStore.advance).toHaveBeenCalledTimes(2)
  expect(await body()).toEqual({ value: 'updated' })
})

test('concurrent invalidations remove intermediate generations without deleting the active response', async () => {
  await body()
  const first = cache
  const second = createJsonCache({ directory })
  let release
  const blocked = new Promise(resolve => { release = resolve })
  const advance = generationStore.advance.getMockImplementation()
  generationStore.advance.mockImplementationOnce(advance).mockImplementationOnce(async () => {
    await blocked
    return advance()
  })
  const invalidations = [first.invalidate(), second.invalidate()]
  try {
    await invalidations[0]
    cache = createJsonCache({ directory })
    await body()
    const intermediate = await generationStore.read()
    expect(await fs.promises.readdir(path.join(directory, intermediate))).toHaveLength(1)
    release()
    await invalidations[1]
    await expect(fs.promises.stat(path.join(directory, intermediate))).rejects.toMatchObject({ code: 'ENOENT' })
    cache = createJsonCache({ directory })
    await body()
    expect(await fs.promises.readdir(directory)).toEqual([await generationStore.read()])
    expect(await body()).toEqual({ value: 'fresh' })
  } finally {
    release()
    await Promise.all(invalidations)
  }
})

test('a cache build prunes abandoned generation directories after restart', async () => {
  await body()
  const abandoned = path.join(directory, await generationStore.read())
  await generationStore.advance()
  cache = createJsonCache({ directory })
  expect(await body()).toEqual({ value: 'fresh' })
  await expect(fs.promises.stat(abandoned)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('an unavailable generation store never serves a cached response', async () => {
  await body()
  generationStore.read.mockRejectedValueOnce(new Error('Generation store unavailable'))
  expect((await request()).status).toBe(500)
  expect(await body()).toEqual({ value: 'fresh' })
})
