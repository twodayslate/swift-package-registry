const { parsePackageRequest } = require('./process')

const async = require('async')

const rawQueueSize = process.env.PROCESS_QUEUE_SIZE
const parsedQueueSize = parseInt(rawQueueSize || '', 10)
const queueConcurrency = Number.isFinite(parsedQueueSize) && parsedQueueSize > 0 ? parsedQueueSize : 1
console.log('addQueue: configured concurrency', queueConcurrency, 'raw:', rawQueueSize)

const pending = new Set()
const addQueue = async.queue(async function (task) {
  try {
    // A moderator may have deleted the row while this job was waiting.
    const Package = task.package.constructor
    const current = await Package.findByPk(task.package.id, {
      attributes: ['id', 'github_id', 'info', 'processing', 'error', 'repository_etag']
    })
    if (current) await parsePackageRequest(task.req, current)
  } finally {
    pending.delete(task.package.id)
  }
}, queueConcurrency)

addQueue.error(function (err, task) {
  const fullName = task && task.package && task.package.info ? task.package.info.full_name : 'unknown'
  console.error('addQueue: task error', fullName, err)
})

addQueue.drain(function () {
  console.log('addQueue: queue drained')
})

function isQueued (pkg) {
  return pending.has(pkg.id)
}

function enqueue (req, pkg) {
  if (isQueued(pkg)) return false
  if (pkg.id != null) pending.add(pkg.id)
  addQueue.push({ req, package: pkg })
  return true
}

async function whenIdle () {
  if (!addQueue.idle()) await addQueue.drain()
}

module.exports = { enqueue, isQueued, whenIdle }
