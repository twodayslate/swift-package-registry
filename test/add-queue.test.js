jest.mock('../lib/process', () => ({ parsePackageRequest: jest.fn() }))

process.env.PROCESS_QUEUE_SIZE = '1'
const { enqueue, isQueued, whenIdle } = require('../lib/add-queue')
const { parsePackageRequest } = require('../lib/process')

const records = new Map()
const Package = { findByPk: jest.fn(async id => records.get(id)) }

function record (id, version = 1) {
  const pkg = { id, version, info: { full_name: 'queue/package' + id }, constructor: Package }
  records.set(id, pkg)
  return pkg
}

function deferred () {
  let complete
  const promise = new Promise(resolve => { complete = resolve })
  return { promise, resolve: complete }
}

beforeEach(() => {
  jest.clearAllMocks()
  records.clear()
})
afterEach(async () => { await whenIdle() })

test('updates to a waiting package use its existing job and reload the latest data', async () => {
  const blocker = record(1)
  const pkg = record(2)
  const started = deferred()
  const finish = deferred()
  parsePackageRequest.mockImplementation(async (source, current) => {
    if (current.id === blocker.id) {
      started.resolve()
      await finish.promise
    }
  })
  try {
    enqueue({}, blocker)
    await started.promise
    enqueue({}, pkg)
    expect(enqueue({}, record(2, 2), { rerunIfRunning: true })).toBe(false)
    expect(enqueue({}, record(2, 3), { rerunIfRunning: true })).toBe(false)
  } finally {
    finish.resolve()
    await whenIdle()
  }
  expect(parsePackageRequest.mock.calls.map(([, current]) => [current.id, current.version]))
    .toEqual([[1, 1], [2, 3]])
  expect(isQueued(pkg)).toBe(false)
})

test.each([false, true])('active updates share one follow-up behind waiting jobs (first run fails: %s)', async fails => {
  const pkg = record(1)
  const waiting = record(2)
  const started = deferred()
  const finish = deferred()
  const initial = {}
  const latest = {}
  const error = new Error('Parser failed')
  const log = jest.spyOn(console, 'error').mockImplementation(() => {})
  parsePackageRequest.mockImplementation(async (source, current) => {
    if (current.id === pkg.id && current.version === 1) {
      started.resolve()
      await finish.promise
      if (fails) throw error
    }
    if (current.id === waiting.id) expect(isQueued(pkg)).toBe(true)
  })
  try {
    enqueue(initial, pkg)
    await started.promise
    enqueue({}, waiting)
    // Website duplicates do not request another pass.
    expect(enqueue({}, pkg)).toBe(false)
    expect(enqueue({}, record(1, 2), { rerunIfRunning: true })).toBe(false)
    expect(enqueue(latest, record(1, 3), { rerunIfRunning: true })).toBe(false)
    expect(parsePackageRequest).toHaveBeenCalledTimes(1)
  } finally {
    finish.resolve()
    await whenIdle()
    log.mockRestore()
  }
  expect(parsePackageRequest.mock.calls.map(([, current]) => [current.id, current.version]))
    .toEqual([[1, 1], [2, 1], [1, 3]])
  expect(parsePackageRequest.mock.calls[2][0]).toBe(latest)
  expect(isQueued(pkg)).toBe(false)
  expect(isQueued(waiting)).toBe(false)
})
