const path = require('path')
const http = require('http')
const net = require('net')
const { once } = require('events')
const Sequelize = require('sequelize')
const nock = require('nock').default

const root = path.join(__dirname, '../..')
const repository = { id: 42, full_name: 'owner/repo', private: false, description: 'Updated by webhook' }
const runtimeKey = process.env.PRIVATE_KEY
let environment
let server

function mock (name, exports) {
  const filename = require.resolve(path.join(root, name))
  require.cache[filename] = { id: filename, filename, loaded: true, exports }
}

const Package = {
  count: async () => 0,
  findAll: async () => [],
  findOne: async () => record,
  update: async values => {
    process.send({ type: 'repository-update', info: values.info })
    return [1]
  }
}
const record = { id: 1, github_id: '42', info: repository, constructor: Package, set: () => {} }
mock('models', {
  Sequelize,
  Package,
  sequelize: {
    authenticate: async () => {
      environment = {
        database: process.env.POSTGRESQL_SERVER,
        token: process.env.GITHUB_PERSONAL_ACCESS_TOKEN,
        clientId: process.env.GITHUB_CLIENT_ID,
        appId: process.env.APP_ID,
        privateKeyMatches: process.env.PRIVATE_KEY === runtimeKey
      }
    },
    cast: Sequelize.cast,
    json: Sequelize.json,
    col: Sequelize.col,
    fn: Sequelize.fn,
    where: Sequelize.where
  }
})
mock('lib/initialize-database', async () => ({ backupTable: null }))
mock('lib/process', { parsePackageContext: async () => {} })

nock.disableNetConnect()
nock('https://api.github.com').persist().get('/app').reply(200, {
  name: 'Swift Package Registry', html_url: 'https://github.com/apps/registry', owner: { id: 1 }
})
nock('https://api.github.com').post('/app/installations/2/access_tokens')
  .reply(201, { token: 'installation-token', expires_at: new Date(Date.now() + 3600000).toISOString() })
nock('https://api.github.com').get('/repos/owner/repo').reply(200, repository)

const listen = http.Server.prototype.listen
http.Server.prototype.listen = function (...args) {
  server = this
  server.once('listening', () => setImmediate(() => {
    process.send({ type: 'ready', address: server.address(), environment })
  }))
  if (process.env.STARTUP_MODE === 'passenger') {
    return listen.call(this, path.join(process.cwd(), 'server.sock'), args[args.length - 1])
  }
  return listen.apply(this, args)
}

async function boot () {
  if (process.env.STARTUP_MODE === 'passenger') {
    global.PhusionPassenger = new (require('events').EventEmitter)()
    // Passenger requires the startup file and does not invoke its exports.
    require(path.join(root, 'app.js'))
  } else {
    const portFinder = net.createServer().listen(0, '127.0.0.1')
    await once(portFinder, 'listening')
    process.env.PORT = String(portFinder.address().port)
    await new Promise(resolve => portFinder.close(resolve))
    await require(path.join(root, 'app.js'))()
  }
}

boot().catch(error => { console.error(error); process.exit(1) })
setTimeout(() => {
  if (!server || !server.listening) {
    console.error('The startup file did not open an HTTP listener')
    process.exit(1)
  }
}, 3000).unref()
