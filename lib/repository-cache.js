const { fn, json, where } = require('sequelize')

async function lookupRepository (Package, client, owner, repo) {
  const cached = await Package.findOne({
    where: where(fn('LOWER', json('info.full_name')), (owner + '/' + repo).toLowerCase())
  })
  return getRepository(client, owner, repo, cached)
}

async function getRepository (client, owner, repo, cached) {
  const params = { owner, repo }
  const etag = cached && cached.info && !cached.info.private && cached.repository_etag
  if (etag) params.headers = { 'if-none-match': etag }

  let response
  try {
    response = await client.repos.get(params)
  } catch (err) {
    // Octokit rejects 304 responses, even though the cached response is valid.
    if (err.status !== 304 || !etag) throw err
    response = { status: 304 }
  }
  if (response.status !== 304) return response
  if (!etag) throw new Error('GitHub returned 304 without a cached repository')

  // A webhook or moderator may have changed/deleted the row during the request.
  const current = await cached.constructor.findByPk(cached.id)
  if (!current || current.repository_etag !== etag) return client.repos.get({ owner, repo })
  return { status: 304, data: current.info, headers: { etag }, cachedPackage: current }
}

function isProcessed (pkg) {
  return pkg.processing === false && !pkg.error && !!pkg.repository_etag &&
    pkg.processed_etag === pkg.repository_etag
}

module.exports = { lookupRepository, getRepository, isProcessed }
