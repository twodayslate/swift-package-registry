const { Op, fn, json, where, literal } = require('sequelize')
const apicache = require('apicache')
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

module.exports = { skippedError, privateCondition, publicPackageWhere, markPrivate, markExistingPrivate }
