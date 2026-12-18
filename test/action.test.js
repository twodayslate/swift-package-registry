const http = require('http')
const { once } = require('events')
const { execFile } = require('child_process')
const { promisify } = require('util')
const path = require('path')

const execute = promisify(execFile)
let server
let origin
let status
let received

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    received = { method: req.method, body: JSON.parse(Buffer.concat(chunks).toString()) }
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ accepted: status === 200 }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  origin = 'http://127.0.0.1:' + server.address().port
})

afterAll(() => new Promise(resolve => server.close(resolve)))

function runAction () {
  return execute(process.execPath, [path.join(__dirname, '../action/index.js')], {
    env: { ...process.env, INPUT_URL: origin, NODE_OPTIONS: '' }
  })
}

test('the bundled Action posts a package and emits its GitHub Actions output', async () => {
  status = 200
  const result = await runAction()
  expect(received).toEqual({ method: 'POST', body: { url: origin } })
  expect(result.stdout).toContain('::set-output name=output::')
  expect(result.stdout).toContain('"accepted":true')
})

test('the bundled Action fails the workflow when the registry request fails', async () => {
  status = 500
  await expect(runAction()).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('::error::') })
})
