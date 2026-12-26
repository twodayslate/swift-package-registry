const fs = require('fs')
const { randomUUID } = require('crypto')
const { pipeline } = require('stream/promises')

const validationTimeoutMs = 30_000

// The fastest download advances the iterator. Other clients can join at any
// time and replay the prefix from the open file at their own pace.
module.exports = function streamExport ({ filename, prepare, generate, isCurrent, remove, onDiskError }) {
  const temporary = filename + '.' + randomUUID() + '.tmp'
  const readers = new Set()
  let file
  let source
  let length = 0
  let advancing
  let publishing = false
  let published = false
  let live

  async function open () {
    await prepare()
    file = await fs.promises.open(temporary, 'wx+')
    source = generate()[Symbol.asyncIterator]()
  }
  const ready = open()

  async function publish () {
    let timer
    try {
      // A stalled check must not keep a large temporary file open indefinitely.
      const deadline = Date.now() + validationTimeoutMs
      const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Export cache validation timed out')), validationTimeoutMs).unref()
      })
      if (!await Promise.race([isCurrent(deadline), timeout])) return
    } catch (error) {
      // All bytes are already available. An unverified file must not become
      // a cache hit, but the current downloads can finish normally.
      console.error('Skipping export cache publication after generation check failed', error)
      return
    } finally {
      clearTimeout(timer)
    }
    try {
      await fs.promises.rename(temporary, filename)
      published = true
    } catch (error) {
      // Invalidation can unlink the temporary file after the version check.
      if (error.code !== 'ENOENT') onDiskError(error)
    }
  }

  async function advance () {
    const { value, done } = await source.next()
    if (done) {
      // End every download immediately. Keep the completed file available
      // for other readers of this generation while validation is pending.
      if (!live) {
        publishing = true
        publish().finally(() => {
          publishing = false
          remove()
          return closeIfIdle()
        }).catch(onDiskError)
      }
      return
    }

    const chunk = Buffer.from(value)
    if (!live) {
      try {
        await file.writeFile(chunk)
        length += chunk.length
        advancing = null
        return { chunk }
      } catch (error) {
        remove()
        onDiskError(error)
      }
    }

    // If the disk fills, new requests bypass the cache. Let existing readers
    // finish together, retaining only one unwritten chunk until all have it.
    live = { ...Promise.withResolvers(), waiting: new Set(readers) }
    return { chunk, resume: live.promise }
  }

  function consumed (res) {
    if (live && live.waiting.delete(res) && !live.waiting.size) {
      advancing = null
      live.resolve()
    }
  }

  async function readChunk (offset) {
    // Positional reads leave the writer's offset unchanged, even when
    // another process has removed this generation's directory.
    const buffer = Buffer.allocUnsafe(Math.min(length - offset, 64 * 1024))
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
    if (!bytesRead) throw Object.assign(new Error('Incomplete export cache file'), { code: 'EIO' })
    return buffer.subarray(0, bytesRead)
  }

  async function * read (res, prefix) {
    let offset = 0
    if (prefix) {
      offset = prefix.length
      yield prefix
    }
    while (true) {
      if (offset < length) {
        const chunk = await readChunk(offset)
        offset += chunk.length
        yield chunk
      } else {
        if (!advancing) {
          advancing = advance().catch(error => {
            // Existing readers will see this failure. New requests must be
            // able to retry before those readers have drained the prefix.
            remove()
            throw error
          })
        }
        const next = await advancing
        if (!next) return
        consumed(res)
        offset += next.chunk.length
        yield next.chunk
        if (next.resume) await next.resume
      }
    }
  }

  async function closeIfIdle () {
    if (readers.size || publishing) return
    remove()
    try {
      // A disconnect can leave a single batch in flight.
      if (advancing) await advancing.catch(() => {})
      if (source) await source.return()
    } finally {
      if (file) await file.close()
      if (!published) await fs.promises.rm(temporary, { force: true }).catch(() => {})
    }
  }

  return async function send (res) {
    readers.add(res)
    try {
      await ready
      // pipeline destroys the response on error. Read the first replay
      // chunk before attaching it so a disk failure can still fall back.
      const prefix = length ? await readChunk(0) : null
      await pipeline(read(res, prefix), res)
    } finally {
      readers.delete(res)
      consumed(res)
      await closeIfIdle()
    }
  }
}
