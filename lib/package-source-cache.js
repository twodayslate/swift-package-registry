const { publicPackageWhere } = require('./package-visibility')
const { versionCondition } = require('./readme-cache')
const latestRelease = require('./latest-release')

function isReadme (path) {
  return /(^|\/)readme(?:\.(?:md|markdown|rst|txt|rdoc|adoc))?$/i.test(path)
}

// Repository metadata ETags also change for stars, descriptions and README
// edits. Reuse parser output when the selected source is identical or GitHub
// can prove that only README files changed since the parsed commit.
module.exports = async function reusePackageSource (client, pkg) {
  if (pkg.processing !== false || pkg.error || !pkg.processed_ref || !pkg.processed_commit) return false
  const release = await latestRelease(client, pkg.info)
  const ref = release?.tag_name || pkg.info.default_branch
  if (ref !== pkg.processed_ref) return false
  const [owner, repo] = pkg.info.full_name.split('/')
  const { data: commit } = await client.request('GET /repos/{owner}/{repo}/commits/{ref}', { owner, repo, ref })
  if (!commit.sha) return false
  if (commit.sha !== pkg.processed_commit) {
    let comparison
    try {
      const response = await client.request('GET /repos/{owner}/{repo}/compare/{base}...{head}', {
        owner, repo, base: pkg.processed_commit, head: commit.sha
      })
      comparison = response.data
    } catch (err) {
      // Rewritten history can make the saved base unavailable. Fall back to
      // normal processing when a comparison cannot establish source reuse.
      if (err.status === 404) return false
      throw err
    }
    // GitHub limits the changed-file list to 300 entries. A full list at that
    // limit, a diverged history, or an unknown source change requires parsing.
    if (comparison.status !== 'ahead' || !Array.isArray(comparison.files) || !comparison.files.length || comparison.files.length >= 300 ||
      !comparison.files.every(file => isReadme(file.filename) && (!file.previous_filename || isReadme(file.previous_filename)))) return false
  }
  const values = { processed_etag: pkg.repository_etag, processed_commit: commit.sha }
  const [count] = await pkg.constructor.update(values, {
    where: {
      ...publicPackageWhere(),
      ...versionCondition(pkg),
      id: pkg.id,
      repository_etag: pkg.repository_etag,
      processed_ref: pkg.processed_ref,
      processed_commit: pkg.processed_commit,
      processing: false,
      error: null
    }
  })
  if (!count) {
    // Another add may have just acknowledged the same documentation change.
    // Losing that race must not turn a README-only update into a Docker job.
    const current = await pkg.constructor.findByPk(pkg.id)
    if (!current || current.info.private || current.info.full_name !== pkg.info.full_name ||
      current.repository_etag !== pkg.repository_etag || current.processed_etag !== pkg.repository_etag ||
      current.processed_ref !== ref || current.processed_commit !== commit.sha || current.processing || current.error) return false
  }
  for (const [key, value] of Object.entries(values)) pkg.set(key, value, { raw: true })
  return true
}
