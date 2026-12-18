const { Op } = require('sequelize')
const rewriteReadmeUrls = require('./readme-urls')
const { publicPackageWhere } = require('./package-visibility')
const isRepositoryDenied = require('./repository-denylist')

// Increment when URL normalization changes. Existing rows refresh on their
// next visit without invalidating any Swift parser output.
const version = 1
const pending = new WeakMap()

function readmeRef (pkg) {
  return pkg.latest_release?.tag_name || pkg.processed_commit || pkg.info.default_branch
}

function versionCondition (pkg) {
  return pkg.latest_release?.tag_name
    ? { 'latest_release.tag_name': pkg.latest_release.tag_name }
    : {
        [Op.or]: [{ latest_release: null }, { 'latest_release.tag_name': null }],
        processed_commit: pkg.processed_commit ?? null,
        ...(!pkg.processed_commit && { 'info.default_branch': pkg.info.default_branch })
      }
}

function apply (pkg, values) {
  if (values) for (const [key, value] of Object.entries(values)) pkg.set(key, value, { raw: true })
}

async function fetchReadme (client, pkg, ref, force) {
  const [owner, repo] = pkg.info.full_name.split('/')
  const headers = { accept: 'application/vnd.github.v3.html' }
  if (!force && pkg.readme_ref === ref && pkg.readme_version === version && pkg.readme_etag) {
    headers['if-none-match'] = pkg.readme_etag
  }
  // Do not let a slow response replace a newer README, a different version,
  // or metadata that has since become private or been reassigned.
  const where = {
    ...publicPackageWhere(),
    ...versionCondition(pkg),
    id: pkg.id,
    github_id: pkg.github_id ?? null,
    'info.full_name': pkg.info.full_name,
    readme: pkg.readme ?? null,
    readme_ref: pkg.readme_ref ?? null,
    readme_etag: pkg.readme_etag ?? null,
    readme_version: pkg.readme_version ?? null
  }
  let response
  try {
    response = await client.request('GET /repos/:owner/:repo/readme', { owner, repo, ref, headers })
  } catch (err) {
    if (err.status === 304 && headers['if-none-match']) return { changed: false }
    if (err.status !== 404) throw err
    response = { status: 404 }
  }
  if (response.status === 304) {
    if (!headers['if-none-match']) throw new Error('GitHub returned 304 without a cached README')
    return { changed: false }
  }

  let html = null
  if (response.status !== 404) {
    if (typeof response.data !== 'string') throw new Error('GitHub returned an invalid README')
    let attachmentUrls = []
    if (response.data.includes('https://private-user-images.githubusercontent.com/')) {
      // The rendered HTML sometimes contains only a short-lived signed URL.
      // Recover the original attachment links from this same ref's Markdown.
      const source = await client.request('GET /repos/:owner/:repo/readme', {
        owner, repo, ref, headers: { accept: 'application/vnd.github.v3.raw' }
      })
      attachmentUrls = typeof source.data === 'string'
        ? source.data.match(/https:\/\/github\.com\/user-attachments\/assets\/[a-f\d-]{36}/gi) || []
        : []
    }
    html = rewriteReadmeUrls(response.data, pkg.info, ref, { attachmentUrls })
  }
  const values = {
    readme: html,
    readme_ref: ref,
    readme_etag: response.headers?.etag || null,
    readme_version: version,
    readme_fetched_at: new Date()
  }
  const [count] = await pkg.constructor.update(values, { where })
  return { changed: count > 0, values: count ? values : null }
}

async function refreshReadme (client, pkg, { ref = readmeRef(pkg), force = false } = {}) {
  if (!ref || pkg.info.private || isRepositoryDenied(pkg.info.full_name)) return { changed: false }
  // A missing README has no ETag. Avoid repeatedly requesting that 404 on
  // every page visit; an explicit add or parser run can still force a check.
  if (!force && pkg.readme === null && pkg.readme_ref === ref && pkg.readme_version === version &&
    Date.now() - new Date(pkg.readme_fetched_at).getTime() < 60 * 60 * 1000) return { changed: false }
  let jobs = pending.get(pkg.constructor)
  if (!jobs) pending.set(pkg.constructor, (jobs = new Map()))
  const key = JSON.stringify([pkg.id, pkg.info.full_name, ref, pkg.readme_etag, pkg.readme_version, force])
  let job = jobs.get(key)
  if (!job) {
    job = fetchReadme(client, pkg, ref, force)
    jobs.set(key, job)
    job.finally(() => jobs.delete(key)).catch(() => {})
  }
  const result = await job
  apply(pkg, result.values)
  return result
}

module.exports = { refreshReadme, readmeRef, versionCondition, version }
