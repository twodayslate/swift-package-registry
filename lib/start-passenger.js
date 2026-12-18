const { createServer } = require('http')
const { createProbot } = require('probot')

module.exports = async function startPassenger (register, { env, log, Octokit }) {
  const app = createProbot({
    env,
    overrides: {
      logLevel: env.LOG_LEVEL || 'info',
      logFormat: env.LOG_FORMAT || (env.NODE_ENV === 'production' ? 'json' : 'pretty'),
      ...(log ? { log } : {}),
      ...(Octokit ? { Octokit } : {})
    }
  })
  const handlers = []
  await app.load(register, { addHandler: handler => handlers.push(handler) })

  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url.split('?')[0] === '/ping') {
        res.writeHead(200, { 'content-type': 'text/plain' }).end('PONG')
        return
      }
      for (const handler of handlers) {
        if (await handler(req, res)) return
      }
      res.writeHead(404).end()
    } catch (error) {
      app.log.error(error)
      if (res.headersSent) res.destroy(error)
      else res.writeHead(500).end()
    }
  })

  // Passenger intercepts listen() and binds a Unix socket. Do not impose
  // Probot Server's TCP-only server.address() validation on that socket.
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host: env.HOST, port: Number(env.PORT || 3000) }, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  if (env.WEBHOOK_PROXY_URL) {
    app.log.warn('Use direct GitHub webhook delivery with Passenger; WEBHOOK_PROXY_URL is supported by the standalone runner.')
  }
  app.log.info('Listening through Phusion Passenger')
  return {
    stop: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
}
