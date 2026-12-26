const fs = require('fs')
const { randomUUID } = require('crypto')
const { pipeline } = require('stream/promises')

// The fastest download advances the iterator. Other clients can join at any
// time and replay the prefix from the open file at their own pace.
module.exports = function streamExport ({ filename, prepare, generate, isCurrent, remove, onDiskError }) {
  const temporary = filename + '.' + randomUUID() + '.tmp'
  const readers = new Set()
  let file
  let source
  let length = 0
  let advancing
  let published = false
  let live

  async function open () {
    await prepare()
    file = await fs.promises.open(temporary, 'wx+')
    source = generate()[Symbol.asyncIterator]()
  }
  const ready = open()

  async function publish () {
    try {
      if (!await isCurrent()) return
    } catch (error) {
      // All bytes are already available. An unverified file must not become
      // a cache hit, but the current downloads can finish normally.
      console.error('Skipping export cache publication after generation check failed', error)
      return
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
      if (!live) await publish()
      remove()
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

  async function * read (res) {
    let offset = 0
    while (true) {
      if (offset < length) {
        // Positional reads leave the writer's offset unchanged, even when
        // another process has removed this generation's directory.
        const buffer = Buffer.allocUnsafe(Math.min(length - offset, 64 * 1024))
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
        if (!bytesRead) throw new Error('Incomplete export cache file')
        offset += bytesRead
        yield buffer.subarray(0, bytesRead)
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

  return async function send (res) {
    readers.add(res)
    try {
      await ready
      await pipeline(read(res), res)
    } finally {
      readers.delete(res)
      consumed(res)
      if (!readers.size) {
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
    }
  }
}
