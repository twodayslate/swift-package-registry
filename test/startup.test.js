const { fork } = require('child_process')
const { once } = require('events')
const { createHmac } = require('crypto')
const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')

jest.setTimeout(10000)

describe.each([
  ['standalone', '/'],
  ['passenger', '/'],
  ['passenger', '/custom-webhooks']
])('%s startup with webhooks at %s', (mode, webhookPath) => {
  let child
  let directory
  let ready
  let updates

  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'spr-boot-'))
    fs.writeFileSync(path.join(directory, '.env'), [
      'APP_ID=999',
      'PRIVATE_KEY=invalid-key-from-file',
      'POSTGRESQL_SERVER=postgres://file.invalid/stale',
      'GITHUB_PERSONAL_ACCESS_TOKEN=file-token',
      'GITHUB_CLIENT_ID=client-from-file'
    ].join('\n'))
    const env = {
      ...process.env,
      NODE_ENV: 'production',
      APP_ID: '123',
      PRIVATE_KEY: fs.readFileSync(path.join(__dirname, 'fixtures/mock-cert.pem'), 'utf8'),
      POSTGRESQL_SERVER: 'postgres://runtime.invalid/registry',
      GITHUB_PERSONAL_ACCESS_TOKEN: 'runtime-token',
      WEBHOOK_SECRET: 'startup-secret',
      WEBHOOK_PATH: webhookPath,
      WEBHOOK_PROXY_URL: '',
      HOST: '127.0.0.1',
      PORT: '3000',
      LOG_LEVEL: 'fatal',
      JSON_CACHE_DIR: path.join(directory, 'cache'),
      STARTUP_MODE: mode
    }
    delete env.GITHUB_CLIENT_ID
    delete env.PRIVATE_KEY_PATH
    child = fork(path.join(__dirname, 'fixtures/server-startup.js'), [], {
      cwd: directory, env, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    })
    let output = ''
    child.stdout.on('data', data => { output += data })
    child.stderr.on('data', data => { output += data })
    updates = []
    ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Startup timed out: ' + output)), 8000)
      child.on('message', message => {
        if (message.type === 'repository-update') updates.push(message.info)
        if (message.type === 'ready') { clearTimeout(timer); resolve(message) }
      })
      child.once('exit', code => {
        clearTimeout(timer)
        reject(new Error('Startup exited with code ' + code + ': ' + output))
      })
    })
  })

  afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
    if (directory) fs.rmSync(directory, { recursive: true, force: true })
  })

  function request (method, url, body, signature) {
    return new Promise((resolve, reject) => {
      const address = typeof ready.address === 'string'
        ? { socketPath: ready.address }
        : { hostname: '127.0.0.1', port: ready.address.port }
      const headers = body
        ? {
            'content-type': 'application/json',
            'x-github-event': 'star',
            'x-github-delivery': 'startup-delivery',
            'x-hub-signature-256': signature || 'sha256=' + createHmac('sha256', 'startup-secret').update(body).digest('hex')
          }
        : {}
      const req = http.request({ ...address, method, path: url, headers }, res => {
        let text = ''
        res.on('data', data => { text += data })
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }))
      })
      req.on('error', reject)
      req.end(body)
    })
  }

  test('serves the homepage without redirects through the host listener', async () => {
    expect(typeof ready.address).toBe(mode === 'passenger' ? 'string' : 'object')
    const response = await request('GET', '/')
    expect(response.status).toBe(200)
    expect(response.headers.location).toBeUndefined()
    expect(response.body).toContain('Popular Swift Packages')
    const head = await request('HEAD', '/')
    expect(head.status).toBe(200)
    expect(head.headers.location).toBeUndefined()
  })

  test('keeps runtime configuration and loads settings supplied only by .env', () => {
    expect(ready.environment).toEqual({
      database: 'postgres://runtime.invalid/registry',
      token: 'runtime-token',
      clientId: 'client-from-file',
      appId: '123',
      privateKeyMatches: true
    })
  })

  test('dispatches signed webhooks and rejects invalid signatures', async () => {
    const repository = { id: 42, full_name: 'owner/repo', private: false, description: 'Updated by webhook' }
    const body = JSON.stringify({ action: 'created', installation: { id: 2 }, repository })
    const updated = new Promise(resolve => {
      const onMessage = message => {
        if (message.type !== 'repository-update') return
        child.removeListener('message', onMessage)
        resolve(message.info)
      }
      child.on('message', onMessage)
    })
    expect((await request('POST', webhookPath, body)).status).toBe(200)
    expect(await updated).toEqual(repository)
    expect((await request('POST', webhookPath, body, 'sha256=' + '0'.repeat(64))).status).toBe(400)
    expect(updates).toHaveLength(1)
  })
})
