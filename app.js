const { run } = require('probot')
const startPassenger = require('./lib/start-passenger')

async function start (options = {}) {
  try {
    process.loadEnvFile()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const env = { ...process.env, ...options.env }
  const passenger = Boolean(global.PhusionPassenger)
  // Probot 14 defaults to localhost. Preserve the previous public listener for
  // containers and reverse proxies while respecting an explicitly set HOST.
  env.HOST = env.HOST || '0.0.0.0'
  const webhookPath = env.WEBHOOK_PATH || '/'
  // Probot's built-in webhook handler also claims GET requests. Keep it off
  // the homepage and register a POST-only root handler through the public API.
  if (!passenger && webhookPath === '/') env.WEBHOOK_PATH = '/api/github/webhooks'

  // Register our website without Probot's default homepage redirect, so no
  // patch to Probot's installed files is needed.
  const register = async (app, server) => {
    if (passenger || webhookPath === '/') {
      const webhooks = await app.getNodeMiddleware({ path: webhookPath })
      server.addHandler((req, res) => req.method === 'POST' && webhooks(req, res))
    }
    await require('./index.js')(app, server)
  }
  const starting = passenger
    ? startPassenger(register, { ...options, env })
    : run(register, { ...options, env })
  // Probot's runner reloads .env synchronously and overwrites process.env.
  // Restore the merged values before asynchronous application loading begins.
  Object.assign(process.env, env)
  return starting
}

if (require.main === module || global.PhusionPassenger) {
  start().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}

module.exports = start
