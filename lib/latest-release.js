const { latestTag, parseTag, compareVersions, availableTags } = require('./swift-package-version')
const { loadSwiftToolchain } = require('./swift-toolchain')

function matchesTag (release, tag, tagsByName, toolsVersion) {
  if (release.tag_name === tag.name) return true
  const releaseTag = tagsByName.get(release.tag_name)
  if (!tag.commit?.sha || releaseTag?.commit?.sha !== tag.commit.sha) return false
  const releaseVersion = parseTag(release.tag_name, toolsVersion)
  const tagVersion = parseTag(tag.name, toolsVersion)
  return releaseVersion && tagVersion && !compareVersions(releaseVersion, tagVersion)
}

module.exports = async function latestRelease (client, info, getToolsVersion = async () => (await loadSwiftToolchain()).version) {
  const [owner, repo] = info.full_name.split('/')
  const params = { owner, repo, per_page: 100 }
  const [releases, tags] = await Promise.all([
    client.paginate('GET /repos/{owner}/{repo}/releases', params),
    client.paginate('GET /repos/{owner}/{repo}/tags', params)
  ])

  // Ordinary tags do not require Docker during webhook ingestion. Marked tags
  // need the actual processing toolchain rather than a hardcoded Swift version.
  const toolsVersion = tags.some(tag => tag.name.includes('@swift-')) ? await getToolsVersion() : undefined
  const tagsByName = new Map(tags.map(tag => [tag.name, tag]))
  const prereleases = releases.filter(candidate => candidate.prerelease)
  // A prerelease must not re-enter selection through its tag or an equivalent
  // version tag pointing to the same commit.
  const eligible = availableTags(tags, toolsVersion).filter(tag => !prereleases.some(release => matchesTag(release, tag, tagsByName, toolsVersion)))
  const latest = latestTag(eligible, toolsVersion)
  if (!latest) return null
  const { tag, version } = latest
  // Use SwiftPM's ordering for eligible tags and published GitHub releases to
  // enrich the selected ref or an equivalent version on the same commit.
  const published = releases.filter(candidate => !candidate.draft && !candidate.prerelease)
  const release = published.find(candidate => candidate.tag_name === tag.name) || published.find(candidate => matchesTag(candidate, tag, tagsByName, toolsVersion))
  if (release) return { ...release, tag_name: tag.name, version: version.version }

  const { data } = await client.request('GET /repos/{owner}/{repo}/commits/{ref}', {
    owner, repo, ref: tag.commit.sha
  })
  // Tags have no publication date in the tags API. Use the tagged commit's
  // date so package pages and collections retain their existing release shape.
  const date = data.commit.committer?.date || data.commit.author?.date
  return {
    tag_name: tag.name,
    version: version.version,
    name: tag.name,
    html_url: info.html_url + '/releases/tag/' + encodeURIComponent(tag.name),
    body: '',
    draft: false,
    prerelease: version.prerelease.length > 0,
    created_at: date,
    published_at: date
  }
}
