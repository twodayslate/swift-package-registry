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

  // The programmatic runner omits Probot's default homepage redirect so the
  // registry owns `/`. No patch to Probot's installed files is needed.
  return run(require('./index.js'), { ...options, env })
}

if (require.main === module) {
  start().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}

module.exports = start
