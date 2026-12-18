const { parsePackageRequest } = require('./process')

const async = require('async')

const rawQueueSize = process.env.PROCESS_QUEUE_SIZE
const parsedQueueSize = parseInt(rawQueueSize || '', 10)
const queueConcurrency = Number.isFinite(parsedQueueSize) && parsedQueueSize > 0 ? parsedQueueSize : 1
console.log('addQueue: configured concurrency', queueConcurrency, 'raw:', rawQueueSize)

const pending = new Map()
const addQueue = async.queue(async function (task) {
  task.running = true
  try {
    // A moderator may have deleted the row while this job was waiting.
    const Package = task.package.constructor
    const current = await Package.findByPk(task.package.id, {
      attributes: ['id', 'github_id', 'info', 'processing', 'error', 'repository_etag', 'processed_commit',
        'readme', 'readme_ref', 'readme_etag', 'readme_version', 'readme_fetched_at']
    })
    if (current) await parsePackageRequest(task.req, current)
  } finally {
    // Updates received during parsing need another pass. Put it at the back of
    // the queue so it shares the concurrency limit and lets waiting jobs run.
    if (task.next) {
      pending.set(task.package.id, task.next)
      addQueue.push(task.next)
    } else {
      pending.delete(task.package.id)
    }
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

function enqueue (req, pkg, { rerunIfRunning = false } = {}) {
  const existing = pending.get(pkg.id)
  if (existing) {
    if (rerunIfRunning && existing.running) existing.next = { req, package: pkg }
    return false
  }
  const task = { req, package: pkg }
  if (pkg.id != null) pending.set(pkg.id, task)
  addQueue.push(task)
  return true
}

async function whenIdle () {
  if (!addQueue.idle()) await addQueue.drain()
}

module.exports = { enqueue, isQueued, whenIdle }
