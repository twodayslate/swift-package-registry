const fs = require('fs')
const path = require('path')
const express = require('express')
const { once } = require('events')
const { Writable } = require('stream')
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
  app.use((err, req, res, next) => {
    if (res.headersSent) return res.destroy()
    res.status(500).json({ error: err.message })
  })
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

// HTTP completion can precede publication or cleanup of the temporary file.
function nextFileOperation (method) {
  const operation = fs.promises[method].bind(fs.promises)
  const completed = Promise.withResolvers()
  jest.spyOn(fs.promises, method).mockImplementationOnce((...args) => {
    const result = operation(...args)
    completed.resolve(result)
    return result
  })
  return completed.promise
}

test('memory serves small responses and a fresh cache instance reuses disk after restart', async () => {
  expect(await body()).toEqual({ value: 'fresh' })
  expect(await body()).toEqual({ value: 'fresh' })
  expect(cache.stats().memoryEntries).toBe(1)
  cache = createJsonCache({ directory })
  expect(await body()).toEqual({ value: 'fresh' })
  expect(generate).toHaveBeenCalledTimes(1)
})

test('a cached page keeps its next link across restarts and drops it on expiry', async () => {
  options.onPage = jest.fn()
  generate.mockResolvedValueOnce({ body: '[1]', hasNext: true })
    .mockResolvedValueOnce({ body: '[2]', hasNext: false })
  expect(await body()).toEqual([1])
  cache = createJsonCache({ directory })
  expect(await body()).toEqual([1])
  expect(options.onPage.mock.calls).toEqual([[true], [true]])
  expect(generate).toHaveBeenCalledTimes(1)

  const folder = path.join(directory, await generationStore.read())
  const [name] = await fs.promises.readdir(folder)
  await fs.promises.utimes(path.join(folder, name), new Date(0), new Date(0))
  cache = createJsonCache({ directory })
  expect(await body()).toEqual([2])
  cache = createJsonCache({ directory })
  expect(await body()).toEqual([2])
  expect(options.onPage).toHaveBeenLastCalledWith(false)
  expect(generate).toHaveBeenCalledTimes(2)
  expect(await fs.promises.readdir(folder)).toHaveLength(1)
})

test('uncached pages send the JSON array and report whether another page exists', async () => {
  cache = createJsonCache({ directory, generationStore: null })
  options.onPage = jest.fn()
  generate.mockResolvedValue({ body: '[1,2]', hasNext: true })
  expect(await body()).toEqual([1, 2])
  expect(options.onPage).toHaveBeenCalledWith(true)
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

test('disk hits work under the default hidden .cache directory', async () => {
  cache = createJsonCache({ directory: path.join(directory, '.cache', 'json') })
  options.memory = false
  expect(await body()).toEqual({ value: 'fresh' })
  expect(await body()).toEqual({ value: 'fresh' })
  expect(generate).toHaveBeenCalledTimes(1)
})

test.each([{}, { range: 'bytes=1-2' }])('a file removed between stat and open leaves no stale response headers (%j)', async headers => {
  // Populate the file before exercising the streaming retry.
  options.memory = false
  generate.mockResolvedValueOnce('[1]')
  expect(await body()).toEqual([1])
  options.stream = true
  generate.mockImplementation(async function * () { yield '[2,3,4]' })
  const open = fs.createReadStream
  jest.spyOn(fs, 'createReadStream').mockImplementationOnce((filename, options) => {
    fs.unlinkSync(filename)
    return open(filename, options)
  })

  const response = await fetch('http://127.0.0.1:' + server.address().port + '/', {
    headers: { ...headers, connection: 'close' }
  })
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('[2,3,4]')
  for (const name of ['content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
    expect(response.headers.get(name)).toBeNull()
  }
  expect(response.headers.get('cache-control')).toBe('no-cache')
  expect(response.headers.get('x-accel-buffering')).toBe('no')
})

test('overlapping cold downloads share the initial file lookup', async () => {
  options = { ...options, stream: true, memory: false }
  generate.mockImplementation(async function * () { yield '[1,2]' })
  const lookup = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const stat = fs.promises.stat.bind(fs.promises)
  jest.spyOn(fs.promises, 'stat').mockImplementationOnce(async filename => {
    lookup.resolve()
    await resume.promise
    return stat(filename)
  })
  const first = body()
  await lookup.promise
  const joined = Promise.withResolvers()
  const read = generationStore.read.getMockImplementation()
  generationStore.read.mockImplementationOnce(async () => {
    setImmediate(joined.resolve)
    return read()
  })
  const second = body()
  await joined.promise
  resume.resolve()
  expect(await Promise.all([first, second])).toEqual([[1, 2], [1, 2]])
  expect(fs.promises.stat).toHaveBeenCalledTimes(1)
  expect(generate).toHaveBeenCalledTimes(1)
})

test('a reader arriving just before publication cannot start a second scan', async () => {
  options = { ...options, stream: true, memory: false }
  const finish = Promise.withResolvers()
  const published = nextFileOperation('rename')
  generate.mockImplementation(async function * () {
    yield '[1'
    await finish.promise
    yield ',2]'
  })
  const first = await request()
  // If the second request looks up the file instead of joining the scan,
  // deliver its ENOENT only after the first scan publishes and detaches.
  const stat = fs.promises.stat.bind(fs.promises)
  jest.spyOn(fs.promises, 'stat').mockImplementationOnce(async filename => {
    try {
      return await stat(filename)
    } catch (error) {
      finish.resolve()
      await published
      await new Promise(resolve => setImmediate(resolve))
      throw error
    }
  })
  const second = await request()
  finish.resolve()
  expect(await first.json()).toEqual([1, 2])
  expect(await second.json()).toEqual([1, 2])
  expect(generate).toHaveBeenCalledTimes(1)
})

test('invalidation during a download never restarts that stream or publishes it to the new generation', async () => {
  options = { ...options, stream: true, memory: false }
  const finish = Promise.withResolvers()
  generate.mockImplementationOnce(async function * () {
    yield '["old",'
    await finish.promise
    yield '"end"]'
  })
  generate.mockImplementation(async function * () { yield '["new"]' })
  const first = await request()
  try {
    await cache.invalidate()
    expect(await body()).toEqual(['new'])
  } finally {
    finish.resolve()
  }
  expect(await first.json()).toEqual(['old', 'end'])
  expect(await body()).toEqual(['new'])
  expect(generate).toHaveBeenCalledTimes(2)
})

test('streaming falls back to the iterator when the cache disk cannot be opened', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
  const filename = path.join(directory, 'blocked')
  await fs.promises.writeFile(filename, 'not a directory')
  cache = createJsonCache({ directory: filename })
  options = { ...options, stream: true, memory: false }
  generate.mockImplementation(async function * () { yield '[1,'; yield '2]' })
  expect(await body()).toEqual([1, 2])
  expect(generate).toHaveBeenCalledTimes(1)
})

test('a failed first replay read lets the joining client restart uncached', async () => {
  options = { ...options, stream: true, memory: false }
  const finish = Promise.withResolvers()
  const open = fs.promises.open.bind(fs.promises)
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
    const file = await open(...args)
    jest.spyOn(file, 'read').mockRejectedValueOnce(Object.assign(new Error('Read failure'), { code: 'EIO' }))
    return file
  })
  generate.mockImplementationOnce(async function * () {
    yield '[1'
    await finish.promise
    yield ',2]'
  })
  generate.mockImplementation(async function * () { yield '[1,2]' })

  const first = await request()
  try {
    expect(await body()).toEqual([1, 2])
    expect(generate).toHaveBeenCalledTimes(2)
  } finally {
    finish.resolve()
    expect(await first.json()).toEqual([1, 2])
  }
})

function failSecondCacheWrite () {
  const open = fs.promises.open.bind(fs.promises)
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
    const file = await open(...args)
    const write = file.writeFile.bind(file)
    jest.spyOn(file, 'writeFile').mockImplementationOnce(write)
      .mockRejectedValueOnce(Object.assign(new Error('Full disk'), { code: 'ENOSPC' }))
    return file
  })
}

test('a disk that fills mid-export lets both active readers finish without caching partial JSON', async () => {
  options = { ...options, stream: true, memory: false }
  const resume = Promise.withResolvers()
  const removed = nextFileOperation('rm')
  failSecondCacheWrite()
  generate.mockImplementation(async function * () {
    yield '[1'
    await resume.promise
    yield ',2'
    yield ',3]'
  })
  const first = await request()
  const second = await request()
  resume.resolve()
  expect(await first.json()).toEqual([1, 2, 3])
  expect(await second.json()).toEqual([1, 2, 3])
  expect(generate).toHaveBeenCalledTimes(1)
  expect(await body()).toEqual([1, 2, 3])
  expect(generate).toHaveBeenCalledTimes(2)
  await removed
  expect(await fs.promises.readdir(path.join(directory, await generationStore.read()))).toEqual([])
})

test('a request in a cache lookup when the disk fills gets the entire export', async () => {
  options = { ...options, stream: true, memory: false }
  failSecondCacheWrite()
  const write = Promise.withResolvers()
  const diskFull = Promise.withResolvers()
  const finish = Promise.withResolvers()
  generate.mockImplementationOnce(async function * () {
    yield '[1'
    await write.promise
    yield ',2'
    diskFull.resolve()
    await finish.promise
    yield ',3]'
  })
  generate.mockImplementation(async function * () { yield '[1,2,3]' })
  const first = await request()
  const lookup = Promise.withResolvers()
  const release = Promise.withResolvers()
  const read = generationStore.read.getMockImplementation()
  generationStore.read.mockImplementationOnce(async () => {
    lookup.resolve()
    await release.promise
    return read()
  })
  const pending = request()
  await lookup.promise
  write.resolve()
  await diskFull.promise
  release.resolve()
  const second = await pending
  finish.resolve()
  expect(await first.json()).toEqual([1, 2, 3])
  expect(await second.json()).toEqual([1, 2, 3])
  expect(generate).toHaveBeenCalledTimes(2)
})

test('a stalled reader of a failed export cannot block a retry or evict the replacement', async () => {
  options = { ...options, stream: true, memory: false }
  const fail = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const failure = new Error('First scan failed')
  generate.mockImplementationOnce(async function * () {
    yield '[1'
    await fail.promise
    throw failure
  })
  generate.mockImplementation(async function * () {
    yield '[2'
    await finish.promise
    yield ']'
  })

  // Hold the first write so this reader stays behind the HTTP client.
  const blocked = Promise.withResolvers()
  const slow = new Writable({
    highWaterMark: 1,
    write (chunk, encoding, callback) { blocked.resolve(callback) }
  })
  slow.type = slow.set = jest.fn()
  const stalled = cache.send({ originalUrl: '/' }, slow, { ...options, generate }).catch(err => err)
  const unblock = await blocked.promise
  const fast = await request()
  fail.resolve()
  await expect(fast.text()).rejects.toThrow()
  const retry = await request()
  unblock()
  try {
    expect(await stalled).toBe(failure)
    const joined = await request()
    finish.resolve()
    expect(await retry.json()).toEqual([2])
    expect(await joined.json()).toEqual([2])
    expect(generate).toHaveBeenCalledTimes(2)
  } finally {
    finish.resolve()
  }
})

test('downloads finish while the final generation check is blocked', async () => {
  options = { ...options, stream: true, memory: false }
  const generation = await generationStore.read()
  const checking = Promise.withResolvers()
  const release = Promise.withResolvers()
  const published = nextFileOperation('rename')
  generate.mockImplementation(async function * () {
    yield '[1,2]'
    generationStore.read.mockImplementationOnce(() => {
      checking.resolve()
      return release.promise
    })
  })

  const first = await request()
  await checking.promise
  let timeout
  try {
    const downloads = Promise.all([first.json(), body()])
    const deadline = new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Waiting for cache validation to end the response')), 1500)
    })
    expect(await Promise.race([downloads, deadline])).toEqual([[1, 2], [1, 2]])
    expect(generate).toHaveBeenCalledTimes(1)
    expect(fs.promises.rename).not.toHaveBeenCalled()
  } finally {
    clearTimeout(timeout)
    release.resolve(generation)
  }
  await published
  cache = createJsonCache({ directory })
  expect(await body()).toEqual([1, 2])
  expect(generate).toHaveBeenCalledTimes(1)
})

test('a failed final generation check skips publication and completes the response', async () => {
  options = { ...options, stream: true, memory: false }
  jest.spyOn(console, 'error').mockImplementation(() => {})
  generate.mockImplementationOnce(async function * () {
    yield '[1,2]'
    generationStore.read.mockRejectedValueOnce(new Error('Generation store unavailable'))
  })
  generate.mockImplementation(async function * () { yield '[3]' })
  expect(await body()).toEqual([1, 2])
  expect(await body()).toEqual([3])
  expect(await body()).toEqual([3])
  expect(generate).toHaveBeenCalledTimes(2)
})

test('a stalled validation releases its temporary file and cannot publish later', async () => {
  options = { ...options, stream: true, memory: false }
  const generation = await generationStore.read()
  const release = Promise.withResolvers()
  const removed = nextFileOperation('rm')
  const rename = jest.spyOn(fs.promises, 'rename')
  jest.spyOn(console, 'error').mockImplementation(() => {})
  generate.mockImplementationOnce(async function * () {
    yield '[1]'
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    generationStore.read.mockReturnValueOnce(release.promise)
  })
  generate.mockImplementation(async function * () { yield '[2]' })
  try {
    expect(await body()).toEqual([1])
    expect(generationStore.read).toHaveBeenLastCalledWith({ deadline: Date.now() + 30_000 })
    await jest.advanceTimersByTimeAsync(30_000)
    await removed
  } finally {
    jest.useRealTimers()
    release.resolve(generation)
  }
  expect(await fs.promises.readdir(path.join(directory, generation))).toEqual([])
  expect(rename).not.toHaveBeenCalled()
  expect(await body()).toEqual([2])
})

test('an aborted download does not interrupt another reader or corrupt the cache', async () => {
  options = { ...options, stream: true, memory: false }
  const finish = Promise.withResolvers()
  const value = '📦'.repeat(50000)
  generate.mockImplementation(async function * () {
    yield '[' + JSON.stringify(value)
    await finish.promise
    yield ',2]'
  })
  const first = await request()
  const second = await request()
  try {
    await first.body.cancel()
  } finally {
    finish.resolve()
  }
  expect(await second.json()).toEqual([value, 2])
  expect(await body()).toEqual([value, 2])
  expect(generate).toHaveBeenCalledTimes(1)
})

test('a database failure after sending bytes aborts the download and discards the partial file', async () => {
  options = { ...options, stream: true, memory: false }
  const fail = Promise.withResolvers()
  const removed = nextFileOperation('rm')
  const published = nextFileOperation('rename')
  generate.mockImplementationOnce(async function * () {
    yield '[1'
    await fail.promise
    throw new Error('Database unavailable')
  })
  generate.mockImplementation(async function * () { yield '[2]' })
  const response = await request()
  fail.resolve()
  await expect(response.text()).rejects.toThrow()
  expect(await body()).toEqual([2])
  await Promise.all([removed, published])
  const files = await fs.promises.readdir(path.join(directory, await generationStore.read()))
  expect(files).toHaveLength(1)
  expect(files[0]).toMatch(/\.json$/)
})
