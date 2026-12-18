const { run } = require('probot')

async function start (options = {}) {
  try {
    process.loadEnvFile()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const env = { ...process.env, ...options.env }
  // Probot 14 defaults to localhost. Preserve the previous public listener for
  // containers and reverse proxies while respecting an explicitly set HOST.
  env.HOST = env.HOST || '0.0.0.0'
  const webhookPath = env.WEBHOOK_PATH || '/'
  // Probot's built-in webhook handler also claims GET requests. Keep it off
  // the homepage and register a POST-only root handler through the public API.
  if (webhookPath === '/') env.WEBHOOK_PATH = '/api/github/webhooks'

  // The programmatic runner omits Probot's default homepage redirect so the
  // registry owns `/`. No patch to Probot's installed files is needed.
  return run(async (app, server) => {
    if (webhookPath === '/') {
      const webhooks = await app.getNodeMiddleware({ path: '/' })
      server.addHandler((req, res) => req.method === 'POST' && webhooks(req, res))
    }
    await require('./index.js')(app, server)
  }, { ...options, env })
}

if (require.main === module) {
  start().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}

module.exports = start
