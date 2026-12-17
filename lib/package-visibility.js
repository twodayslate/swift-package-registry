const { Op, fn, json, where, literal } = require('sequelize')
const apicache = require('apicache')
const isRepositoryDenied = require('./repository-denylist')
const deniedNames = require('../repository-denylist.json').map(name => name.toLowerCase())

const skippedError = 'Skipped private or excluded repository'

function privateCondition (isPrivate) {
  return where(fn('COALESCE', json('info.private'), 'false'), isPrivate ? 'true' : 'false')
}

function publicPackageWhere () {
  return {
    [Op.and]: [
      privateCondition(false),
      where(fn('LOWER', json('info.full_name')), { [Op.notIn]: deniedNames }),
      { [Op.or]: [{ error: null }, { error: { [Op.ne]: skippedError } }] }
    ]
  }
}

// Check visibility in the UPDATE itself. A private webhook may have arrived
// since the caller read this row or started the GitHub request.
async function savePublicMetadata (pkg, info, client, etag = null) {
  const wasPrivate = !!(pkg.info && pkg.info.private)
  const condition = { id: pkg.id, [Op.and]: [privateCondition(wasPrivate)] }
  if (wasPrivate) {
    // Only a fresh lookup started after observing the private state can reopen it.
    if (!client || !pkg.updatedAt) return false
    condition.updatedAt = pkg.updatedAt
    const [owner, repo] = info.full_name.split('/')
    const fresh = await client.rest.repos.get({ owner, repo })
    info = fresh.data
    etag = (fresh.headers && fresh.headers.etag) || null
    if (info.private !== false) return false
  }
  const expectedId = pkg.github_id != null ? pkg.github_id : pkg.info && pkg.info.id
  if (info.private || isRepositoryDenied(info.full_name) ||
    (expectedId != null && String(info.id) !== String(expectedId))) return false

  // Metadata from a webhook has no validator; discard any older cached ETag.
  const [count] = await pkg.constructor.update({ info, repository_etag: etag }, { where: condition })
  if (!count) return false
  // Later saves of parser output must not write the metadata a second time.
  pkg.set('info', info, { raw: true })
  pkg.set('repository_etag', etag, { raw: true })
  if (wasPrivate) apicache.clear()
  return true
}

// Keep the last public details and diagnostic history. Never import private metadata.
async function markPrivate (pkg) {
  pkg.info = { ...pkg.info, private: true }
  pkg.processing = false
  await pkg.save({ fields: ['info', 'processing'] })
  apicache.clear()
  return pkg
}

async function markExistingPrivate (Package, repo) {
  if (repo.id == null) return
  // Legacy rows may have the GitHub ID only in the stored repository JSON.
  const [count] = await Package.update({
    info: literal('"info" || \'{"private": true}\'::jsonb'),
    processing: false
  }, {
    where: {
      [Op.or]: [
        { github_id: repo.id },
        { github_id: null, [Op.and]: [where(json('info.id'), String(repo.id))] }
      ]
    }
  })
  if (count) apicache.clear()
}

module.exports = { skippedError, privateCondition, publicPackageWhere, savePublicMetadata, markPrivate, markExistingPrivate }
