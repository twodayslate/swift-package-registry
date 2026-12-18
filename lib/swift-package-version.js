// Follow SwiftPM's Version(tag:) and TSCUtility.Version parsing/comparison:
// https://github.com/swiftlang/swift-package-manager/blob/main/Sources/Basics/Version%2BExtensions.swift
// https://github.com/swiftlang/swift-tools-support-core/blob/main/Sources/TSCUtility/Version.swift
const maxInteger = 9223372036854775807n

function swiftInteger (value) {
  if (!/^-?[0-9]+$/.test(value)) return null
  const number = BigInt(value)
  return number >= -maxInteger - 1n && number <= maxInteger ? number : null
}

function versionSpecificKeys (toolsVersion) {
  const version = parseTag(toolsVersion)
  if (!version) throw new Error('Invalid Swift toolchain version: ' + toolsVersion)
  return [3, 2, 1].map(count => '@swift-' + version.core.slice(0, count).join('.'))
}

function parseTag (tag, toolsVersion) {
  if (typeof tag !== 'string') return null
  if (toolsVersion) {
    const key = versionSpecificKeys(toolsVersion).find(key => tag.endsWith(key))
    if (key) tag = tag.slice(0, -key.length)
  }
  const parts = /^v?([0-9]+)\.([0-9]+)(?:\.([0-9]+))?(?:-([a-zA-Z0-9.-]*))?(?:\+([a-zA-Z0-9.-]*))?$/.exec(tag)
  if (!parts || parts[0] !== tag) return null
  const core = [parts[1], parts[2], parts[3] || '0'].map(swiftInteger)
  if (core.includes(null)) return null
  const prerelease = parts[4] === undefined ? [] : parts[4].split('.')
  const metadata = parts[5] === undefined ? [] : parts[5].split('.')
  return {
    core,
    prerelease,
    version: core.join('.') + (prerelease.length ? '-' + prerelease.join('.') : '') + (metadata.length ? '+' + metadata.join('.') : '')
  }
}

function compare (left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function compareVersions (left, right) {
  for (let index = 0; index < 3; index++) {
    const order = compare(left.core[index], right.core[index])
    if (order) return order
  }
  if (!left.prerelease.length) return right.prerelease.length ? 1 : 0
  if (!right.prerelease.length) return -1
  for (let index = 0; index < Math.min(left.prerelease.length, right.prerelease.length); index++) {
    const a = left.prerelease[index]
    const b = right.prerelease[index]
    if (a === b) continue
    const aNumber = swiftInteger(a)
    const bNumber = swiftInteger(b)
    if (aNumber !== null && bNumber !== null) return compare(aNumber, bNumber)
    if (aNumber !== null) return -1
    if (bNumber !== null) return 1
    return compare(a, b)
  }
  return compare(left.prerelease.length, right.prerelease.length)
}

// SwiftPM only considers matching version-specific tags when any exist.
// Apply this before registry policy filters so excluded tags cannot bring the
// version-independent namespace back into selection.
function availableTags (tags, toolsVersion) {
  const valid = tags.filter(tag => parseTag(tag.name, toolsVersion))
  const specific = valid.filter(tag => tag.name.includes('@swift-'))
  return specific.length ? specific : valid
}

function latestTag (tags, toolsVersion) {
  let latest = null
  // Git's default tag listing is alphabetical. For equivalent versions SwiftPM
  // prefers more dot-separated components, then a tag without the v prefix.
  for (const tag of availableTags(tags, toolsVersion).sort((a, b) => compare(a.name, b.name))) {
    const version = parseTag(tag.name, toolsVersion)
    const order = latest ? compareVersions(version, latest.version) : 1
    if (order < 0) continue
    if (latest && !order) {
      const specificity = compare(tag.name.split('.').length, latest.tag.name.split('.').length)
      if (specificity < 0 || (!specificity && tag.name.startsWith('v') && !latest.tag.name.startsWith('v'))) continue
    }
    latest = { tag, version }
  }
  return latest
}

module.exports = { parseTag, compareVersions, availableTags, latestTag }
