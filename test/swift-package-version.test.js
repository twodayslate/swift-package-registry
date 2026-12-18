const { parseTag, compareVersions, latestTag } = require('../lib/swift-package-version')

test.each([
  ['1.2.3', '1.2.3'],
  ['v1.2.3', '1.2.3'],
  ['1.2', '1.2.0'],
  ['v1.2', '1.2.0'],
  ['01.02.003', '1.2.3'],
  ['1.2-rc.1+build.7', '1.2.0-rc.1+build.7'],
  ['1.2.3-beta.01', '1.2.3-beta.01'],
  ['9223372036854775807.0.0', '9223372036854775807.0.0']
])('parses SwiftPM tag %s as %s', (tag, version) => {
  expect(parseTag(tag).version).toBe(version)
})

test.each(['nightly', '1', 'V1.2.3', 'version1.2.3', '=1.2.3', '1.2.3.4', '1.2.3-beta_1', '1.2.3+💻', '1.2.3\n', '9223372036854775808.0.0', null])('ignores tags SwiftPM cannot parse: %s', tag => {
  expect(parseTag(tag)).toBeNull()
})

test.each([
  ['1.9.0', '1.10.0'],
  ['1.0.0-alpha', '1.0.0-alpha.1'],
  ['1.0.0-alpha.1', '1.0.0-alpha.beta'],
  ['1.0.0-beta.2', '1.0.0-beta.11'],
  ['1.0.0-rc.1', '1.0.0'],
  ['1.0.0', '1.1.0-beta'],
  ['9007199254740992.0.0', '9007199254740993.0.0']
])('orders %s before %s like SwiftPM', (a, b) => {
  expect(compareVersions(parseTag(a), parseTag(b))).toBe(-1)
  expect(compareVersions(parseTag(b), parseTag(a))).toBe(1)
})

test('ignores build metadata when comparing versions', () => {
  expect(compareVersions(parseTag('1.0.0+a'), parseTag('v1.0.0+b'))).toBe(0)
})

test.each([
  [['v1.2.0', '1.2.0'], '1.2.0'],
  [['1.2.0', 'v1.2.0'], '1.2.0'],
  [['1.2', 'v1.2.0'], 'v1.2.0'],
  [['v1.2.0', '1.2'], 'v1.2.0'],
  [['1.2', 'v1.2', 'v1.2.0', '1.2.0'], '1.2.0']
])('uses SwiftPM tag preferences for %j', (names, name) => {
  expect(latestTag(names.map(name => ({ name }))).tag.name).toBe(name)
})

test('discovers prerelease versions in SwiftPM order', () => {
  const names = ['1.0.0-alpha.1', '1.0.0-beta.1', '1.0.0', '1.0.1', '1.0.2-dev', '1.0.2-dev.2', '1.0.4-alpha']
  expect(names.map(tag => parseTag(tag)).sort(compareVersions).map(version => version.version)).toEqual(names)
})

test.each(['6', '6.4', '6.4.4'])('parses tags matching Swift toolchain suffix @swift-%s', suffix => {
  expect(parseTag('v1.2-beta.1@swift-' + suffix, '6.4.4').version).toBe('1.2.0-beta.1')
})

test.each(['5', '6.3', '6.4.3', '06', '6.4.4.1'])('ignores nonmatching Swift toolchain suffix @swift-%s', suffix => {
  expect(parseTag('1.2.0@swift-' + suffix, '6.4.4')).toBeNull()
})

test.each([
  [['1.0.0', '1.2.0@swift-6', '1.3.0'], '1.2.0@swift-6'],
  [['1.0.0', '1.2.0@swift-5', '1.3.0'], '1.3.0'],
  [['1.2.0@swift-6', '1.3.0@swift-6.4', '1.1.0@swift-6.4.4', '9.0.0'], '1.3.0@swift-6.4'],
  [['v1.2.0@swift-6', '1.2.0@swift-6'], '1.2.0@swift-6'],
  [['1.2.0@swift-6', '1.2.0@swift-6.4', '1.2.0@swift-6.4.4'], '1.2.0@swift-6.4.4'],
  [['nightly@swift-6', '1.3.0'], '1.3.0']
])('uses SwiftPM version-specific tag selection for %j', (names, name) => {
  const latest = latestTag(names.map(name => ({ name })), '6.4.4')
  expect(latest.tag.name).toBe(name)
  expect(latest.version.version).not.toContain('@swift-')
})
