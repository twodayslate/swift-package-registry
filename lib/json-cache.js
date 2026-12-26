const fs = require('fs')
const path = require('path')
const { createHash, randomUUID } = require('crypto')
const { Readable } = require('stream')
const { pipeline } = require('stream/promises')
const streamExport = require('./stream-export')

const ioErrors = new Set(['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'EMFILE', 'ENFILE', 'EIO', 'ENOTDIR', 'EISDIR'])

function sendFile (res, filename, paged) {
  const status = res.statusCode
  return new Promise((resolve, reject) => {
    res.sendFile(path.basename(filename), {
      root: path.dirname(filename),
      cacheControl: false,
      // A one-second timestamp cannot distinguish rapid pagination changes.
      lastModified: !paged
    }, error => {
      if (!error) return resolve()
      // Express sets metadata (and possibly 206) after stat, before open.
      // A retry can stream a different generation with a different size.
      if (!res.headersSent && (error.code === 'ENOENT' || ioErrors.has(error.code))) {
        res.statusCode = status
        for (const name of ['Content-Length', 'Content-Range', 'Accept-Ranges', 'Last-Modified', 'ETag']) {
          res.removeHeader(name)
        }
      }
      reject(error)
    })
  })
}

function createJsonCache ({ directory, generationStore, memoryBytes = 32 * 1024 * 1024, entryBytes = 1024 * 1024 } = {}) {
  if (![memoryBytes, entryBytes].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('JSON cache memory limits must be nonnegative byte counts')
  }
  const memory = new Map()
  const pending = new Map()
  const exportsInProgress = new Map()
  let usedBytes = 0
  let generation
  let cleanedGeneration
  let disabled = false
  let lastPrune = 0

  function clearMemory () {
    memory.clear()
    usedBytes = 0
  }

  function disable (error) {
    clearMemory()
    if (!disabled) console.error('JSON disk cache unavailable; serving uncached responses:', error.message)
    disabled = true
  }

  async function currentGeneration () {
    const value = await generationStore.read()
    if (!/^[a-f0-9-]{36}$/.test(value)) {
      const error = new Error('Invalid JSON cache generation')
      error.code = 'EIO'
      throw error
    }
    if (value !== generation) {
      clearMemory()
      generation = value
    }
    return value
  }

  async function invalidate () {
    clearMemory()
    if (!generationStore) return
    // Advance the durable token even when this process's cache disk is disabled.
    // A disk failure must not leave other workers or restarts trusting old data.
    generation = await generationStore.advance()
    await refresh()
  }

  async function refresh () {
    if (!generationStore) return true
    try {
      const current = await currentGeneration()
      if (current === cleanedGeneration) return false
      await removeObsoleteGenerations()
      cleanedGeneration = current
    } catch (error) {
      disable(error)
    }
    return true
  }

  async function removeObsoleteGenerations () {
    let entries
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    // List before reading the token: a newly published UUID cannot already be
    // in this list unless its publication precedes this generation read.
    const current = await currentGeneration()
    for (const entry of entries) {
      if (entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name) && entry.name !== current) {
        await fs.promises.rm(path.join(directory, entry.name), { recursive: true, force: true })
      }
    }
  }

  function remember (key, entry) {
    const { body } = entry
    if (body.length > entryBytes || body.length > memoryBytes) return
    const previous = memory.get(key)
    if (previous) usedBytes -= previous.body.length
    memory.delete(key)
    while (usedBytes + body.length > memoryBytes || memory.size >= 256) {
      const oldest = memory.keys().next().value
      usedBytes -= memory.get(oldest).body.length
      memory.delete(oldest)
    }
    memory.set(key, entry)
    usedBytes += body.length
  }

  async function prune (folder) {
    if (Date.now() - lastPrune < 10 * 60 * 1000) return
    lastPrune = Date.now()
    await removeObsoleteGenerations()
    for (const name of await fs.promises.readdir(folder)) {
      const match = /^(\d+)-[a-f0-9]{64}(?:\.more)?\.json$/.exec(name)
      if (!match) continue
      const filename = path.join(folder, name)
      try {
        const stat = await fs.promises.stat(filename)
        if (stat.mtimeMs + Number(match[1]) <= Date.now()) await fs.promises.unlink(filename)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
  }

  async function responseData (generate, paged) {
    const result = await generate()
    const { body, hasNext } = paged ? result : { body: result }
    const chunks = typeof body === 'string' || Buffer.isBuffer(body) ? [body] : body
    return { chunks, hasNext }
  }

  async function cachedFile (filename, ttl, hasNext = false) {
    try {
      const stat = await fs.promises.stat(filename)
      if (stat.mtimeMs + ttl > Date.now()) return { filename, size: stat.size, expiresAt: stat.mtimeMs + ttl, hasNext }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  async function entry (version, key, ttl, generate, streamingResponse, paged) {
    const folder = path.join(directory, version)
    const filename = path.join(folder, ttl + '-' + createHash('sha256').update(key).digest('hex') + '.json')
    const prepare = async () => {
      await fs.promises.mkdir(folder, { recursive: true })
      await prune(folder)
    }
    if (streamingResponse) {
      if (disabled) return null
      // Share the lookup as well as the scan. A separate stat could deliver
      // an old miss after another reader has already published the file.
      let job = exportsInProgress.get(filename)
      if (!job) {
        job = { lookup: cachedFile(filename, ttl) }
        exportsInProgress.set(filename, job)
      }
      if (!job.send) {
        const remove = () => {
          // A slow client can finish after a retry has started.
          if (exportsInProgress.get(filename) === job) exportsInProgress.delete(filename)
        }
        try {
          const cached = await job.lookup
          if (disabled) return null
          if (cached) return cached
          job.send ??= streamExport({
            filename,
            prepare,
            generate,
            isCurrent: async deadline => !disabled && await generationStore.read({ deadline }) === version,
            remove,
            onDiskError: disable
          })
        } finally {
          if (!job.send) remove()
        }
      }
      await job.send(streamingResponse)
      return { sent: true }
    }
    const cached = await cachedFile(filename, ttl)
    if (cached) return cached
    // Publish the continuation flag atomically with the body. This keeps
    // large pages streamable from disk without parsing JSON or counting rows.
    const moreFilename = filename.replace(/\.json$/, '.more.json')
    if (paged) {
      const more = await cachedFile(moreFilename, ttl, true)
      if (more) return more
    }
    const pendingKey = version + ':' + filename
    if (!pending.has(pendingKey)) {
      const building = (async () => {
        await prepare()
        const temporary = filename + '.' + randomUUID() + '.tmp'
        try {
          const { chunks, hasNext } = await responseData(generate, paged)
          await pipeline(Readable.from(chunks), fs.createWriteStream(temporary))
          if (await currentGeneration() !== version) return null
          const target = hasNext ? moreFilename : filename
          await fs.promises.rename(temporary, target)
          const stat = await fs.promises.stat(target)
          return { filename: target, size: stat.size, expiresAt: stat.mtimeMs + ttl, hasNext }
        } finally {
          await fs.promises.rm(temporary, { force: true }).catch(() => {})
        }
      })()
      pending.set(pendingKey, building)
      building.finally(() => pending.delete(pendingKey)).catch(() => {})
    }
    return pending.get(pendingKey)
  }

  async function send (req, res, { ttl, generate, onPage, stream = false, memory: useMemory = true, key = req.originalUrl || req.url }) {
    const paged = Boolean(onPage)
    function setPageHeaders (entry) {
      if (!paged) return
      onPage(entry.hasNext)
      // A 304 would retain a cached Next link even if the same rows now end
      // the search. Include the flag in the validator without reading large files.
      entry.etag ??= 'W/"' + createHash('sha256')
        .update(entry.hasNext ? '1' : '0')
        .update(entry.body ?? `${entry.filename}:${entry.size}:${entry.expiresAt}`)
        .digest('base64url') + '"'
      res.set('ETag', entry.etag)
    }

    res.type('json')
    // Clients revalidate; server-side TTLs never prevent package invalidation.
    res.set('Cache-Control', 'no-cache')
    if (stream) {
      res.set('X-Accel-Buffering', 'no')
      if (req.method === 'HEAD') return res.end()
    }
    if (generationStore) {
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          if (disabled) break
          const version = await currentGeneration()
          const memoryKey = version + ':' + ttl + ':' + key
          const cached = memory.get(memoryKey)
          if (useMemory && cached && cached.expiresAt > Date.now()) {
            memory.delete(memoryKey)
            memory.set(memoryKey, cached)
            setPageHeaders(cached)
            res.send(cached.body)
            return
          }
          if (cached) {
            usedBytes -= cached.body.length
            memory.delete(memoryKey)
          }
          try {
            const result = await entry(version, key, ttl, generate, stream ? res : null, paged)
            if (result?.sent) return
            if (!result || await currentGeneration() !== version) continue
            if (useMemory && result.size <= entryBytes && result.size <= memoryBytes) {
              const body = await fs.promises.readFile(result.filename)
              if (await currentGeneration() !== version) continue
              const buffered = { body, expiresAt: result.expiresAt, hasNext: result.hasNext }
              remember(memoryKey, buffered)
              setPageHeaders(buffered)
              res.send(body)
              return
            }
            setPageHeaders(result)
            await sendFile(res, result.filename, paged)
            return
          } catch (error) {
            if (error.code !== 'ENOENT' || res.headersSent) throw error
          }
        }
      } catch (error) {
        if (res.headersSent || !ioErrors.has(error.code)) throw error
        disable(error)
      }
    }
    // A failed cache disk must not take the API down or buffer a large export.
    if (req.method === 'HEAD' && !paged) return res.end()
    const { chunks, hasNext } = await responseData(generate, paged)
    onPage?.(hasNext)
    if (req.method === 'HEAD') return res.end()
    await pipeline(Readable.from(chunks), res)
  }

  function setGenerationStore (store) {
    generationStore = store
    generation = undefined
    cleanedGeneration = undefined
    disabled = false
    clearMemory()
  }

  return { send, invalidate, refresh, setGenerationStore, directory, stats: () => ({ memoryBytes: usedBytes, memoryEntries: memory.size }) }
}

const namespace = createHash('sha256').update(JSON.stringify({
  database: process.env.POSTGRESQL_SERVER || 'postgres://localhost:5432/spr',
  denylist: require('../repository-denylist.json'),
  version: require('../package.json').version
})).digest('hex').slice(0, 16)

module.exports = createJsonCache({
  directory: path.resolve(process.env.JSON_CACHE_DIR || path.join(__dirname, '..', '.cache', 'json'), 'v1-' + namespace),
  memoryBytes: Number(process.env.JSON_CACHE_MEMORY_BYTES || 32 * 1024 * 1024),
  entryBytes: Number(process.env.JSON_CACHE_MEMORY_ENTRY_BYTES || 1024 * 1024)
})
module.exports.createJsonCache = createJsonCache
