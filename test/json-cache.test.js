const fs = require('fs')
const path = require('path')
const express = require('express')
const { once } = require('events')
const { createJsonCache } = require('../lib/json-cache')

let cache
let server
let generate
let options
let directory

beforeEach(async () => {
  directory = await fs.promises.mkdtemp(path.join(process.env.JSON_CACHE_DIR, 'cache-'))
  cache = createJsonCache({ directory, memoryBytes: 100, entryBytes: 50 })
  options = { ttl: 60000 }
  generate = jest.fn(async () => JSON.stringify({ value: 'fresh' }))
  const app = express()
  app.get('*', (req, res, next) => cache.send(req, res, { ...options, generate }).catch(next))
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
  const generation = await fs.promises.readFile(path.join(directory, 'generation'), 'utf8')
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
  const generation = await fs.promises.readFile(path.join(directory, 'generation'), 'utf8')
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
