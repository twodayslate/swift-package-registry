const { Octokit } = require('@octokit/rest')
const latestRelease = require('../lib/latest-release')

const info = { full_name: 'owner/repo', html_url: 'https://github.com/owner/repo' }
const date = '2025-01-02T03:04:05Z'
let client
let responses

beforeEach(() => {
  responses = new Map()
  client = new Octokit({
    request: {
      fetch: async url => {
        const response = responses.get(url)
        if (!response) throw new Error('Unexpected request: ' + url)
        responses.delete(url)
        return response
      }
    }
  })
})
afterEach(() => { expect([...responses.keys()]).toEqual([]) })

function respond (path, data, headers = {}, status = 200) {
  responses.set('https://api.github.com' + path, new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json', ...headers }
  }))
}

function lists (releases, tags) {
  respond('/repos/owner/repo/releases?per_page=100', releases)
  respond('/repos/owner/repo/tags?per_page=100', tags)
}

function tags (names) {
  return names.map(name => ({ name, commit: { sha: name } }))
}

function commit (tag = 'v1.10.0') {
  respond('/repos/owner/repo/commits/' + tag, { commit: { committer: { date } } })
}

test('selects the greatest tag when there are no releases and preserves its original ref', async () => {
  lists([], ['v1.9.0', 'v1.10.0', 'v1.2.0'].map(name => ({ name, commit: { sha: name } })))
  commit()
  expect(await latestRelease(client, info)).toEqual({
    tag_name: 'v1.10.0',
    name: 'v1.10.0',
    html_url: 'https://github.com/owner/repo/releases/tag/v1.10.0',
    body: '',
    draft: false,
    prerelease: false,
    created_at: date,
    published_at: date
  })
})

test('uses the release metadata for the greatest tag regardless of API order or publication date', async () => {
  const release = { tag_name: 'v2.0.0', body: 'Release notes', published_at: date }
  lists([{ tag_name: '1.9.0' }, release, { tag_name: '1.10.0' }], tags(['1.9.0', 'v2.0.0', '1.10.0', '1.8.0']))
  expect(await latestRelease(client, info)).toEqual(release)
})

test('a newer tag takes precedence over a published release', async () => {
  lists([{ tag_name: '1.0.0', body: 'Old notes' }], [{ name: 'v1.10.0', commit: { sha: 'v1.10.0' } }])
  commit()
  expect(await latestRelease(client, info)).toMatchObject({ tag_name: 'v1.10.0', body: '' })
})

test('retains release metadata for equivalent version tags on the same commit while preferring the unprefixed ref', async () => {
  const release = { tag_name: 'v1.10.0', name: 'Latest release', body: 'Release notes', created_at: date }
  lists([release], ['1.10.0', 'v1.10.0'].map(name => ({ name, commit: { sha: 'abc123' } })))
  expect(await latestRelease(client, info)).toEqual({ ...release, tag_name: '1.10.0' })
})

test('does not attach release notes from an equivalent version tag on a different commit', async () => {
  lists([{ tag_name: 'v1.10.0', body: 'Notes for a different commit' }], tags(['1.10.0', 'v1.10.0']))
  commit('1.10.0')
  expect(await latestRelease(client, info)).toMatchObject({ tag_name: '1.10.0', body: '' })
})

test('ignores release versions without a corresponding Git tag', async () => {
  lists([{ tag_name: '9.0.0', body: 'Unresolvable release' }], tags(['v1.10.0']))
  commit()
  expect(await latestRelease(client, info)).toMatchObject({ tag_name: 'v1.10.0', body: '' })
})

test('excludes a stable-looking tag marked prerelease on GitHub and retains the next eligible release notes', async () => {
  const release = { tag_name: '1.0.0', body: 'Published notes' }
  lists([release, { tag_name: '2.0.0', prerelease: true, body: 'Preview notes' }], tags(['1.0.0', '2.0.0']))
  expect(await latestRelease(client, info)).toEqual(release)
})

test('excludes equivalent prerelease tag aliases on the same commit', async () => {
  const release = { tag_name: '1.0.0', body: 'Published notes' }
  lists([release, { tag_name: 'v2.0.0', prerelease: true }],
    ['1.0.0', '2.0', '2.0.0', 'v2.0.0'].map(name => ({ name, commit: { sha: 'abc123' } })))
  expect(await latestRelease(client, info)).toEqual(release)
})

test('a prerelease flag does not exclude an equivalent version tag on a different commit', async () => {
  lists([{ tag_name: 'v2.0.0', prerelease: true }], tags(['2.0.0', 'v2.0.0']))
  commit('2.0.0')
  expect(await latestRelease(client, info)).toMatchObject({ tag_name: '2.0.0', body: '' })
})

test('returns null when every version tag is marked prerelease on GitHub', async () => {
  lists([{ tag_name: '2.0.0', prerelease: true }], tags(['2.0.0']))
  expect(await latestRelease(client, info)).toBeNull()
})

test('honors prerelease flags from later release pages', async () => {
  const release = { tag_name: '1.0.0', body: 'Published notes' }
  respond('/repos/owner/repo/releases?per_page=100', [release], {
    link: '<https://api.github.com/repos/owner/repo/releases?per_page=100&page=2>; rel="next"'
  })
  respond('/repos/owner/repo/releases?per_page=100&page=2', [{ tag_name: '2.0.0', prerelease: true }])
  respond('/repos/owner/repo/tags?per_page=100', tags(['1.0.0', '2.0.0']))
  expect(await latestRelease(client, info)).toEqual(release)
})

test('a draft flag does not hide a Git tag and its private release details are never returned', async () => {
  lists([{ tag_name: 'v1.10.0', draft: true, name: 'Private draft title', body: 'Private draft notes' }], tags(['1.0.0', 'v1.10.0']))
  commit()
  expect(await latestRelease(client, info)).toMatchObject({ tag_name: 'v1.10.0', name: 'v1.10.0', body: '', draft: false })
})

test('discovers and orders prerelease tags as SwiftPM does', async () => {
  lists([], tags(['1.0.0', '1.1.0-beta.2', '1.1.0-beta.11']))
  commit('1.1.0-beta.11')
  expect(await latestRelease(client, info)).toMatchObject({ tag_name: '1.1.0-beta.11', prerelease: true })
})

test('a stable tag sorts after prerelease tags with the same version core', async () => {
  lists([], tags(['1.1.0-beta.11', '1.1.0']))
  commit('1.1.0')
  expect(await latestRelease(client, info)).toMatchObject({ tag_name: '1.1.0', prerelease: false })
})

test.each([false, true])('returns null without version tags (empty: %s)', async empty => {
  lists(empty ? [] : [{ tag_name: '1.0.0' }], empty ? [] : tags(['nightly', '1', 'version2.0.0']))
  expect(await latestRelease(client, info)).toBeNull()
})

test.each(['releases', 'tags'])('compares versions on every page of %s', async source => {
  const isRelease = source === 'releases'
  const releases = isRelease ? [{ tag_name: '1.0.0' }] : []
  const tagList = tags(isRelease ? ['v1.10.0'] : ['1.0.0'])
  respond('/repos/owner/repo/releases?per_page=100', releases,
    isRelease ? { link: '<https://api.github.com/repos/owner/repo/releases?per_page=100&page=2>; rel="next"' } : {})
  respond('/repos/owner/repo/tags?per_page=100', tagList,
    isRelease ? {} : { link: '<https://api.github.com/repos/owner/repo/tags?per_page=100&page=2>; rel="next"' })
  respond('/repos/owner/repo/' + source + '?per_page=100&page=2',
    isRelease ? [{ tag_name: 'v1.10.0', body: 'Notes on the second page' }] : tags(['v1.10.0']))
  if (!isRelease) commit()
  expect(await latestRelease(client, info)).toMatchObject({ tag_name: 'v1.10.0', ...(isRelease ? { body: 'Notes on the second page' } : {}) })
})

test('uses the commit author date when the committer date is unavailable', async () => {
  lists([], [{ name: 'v1.10.0', commit: { sha: 'abc123' } }])
  respond('/repos/owner/repo/commits/abc123', { commit: { committer: null, author: { date } } })
  expect(await latestRelease(client, info)).toMatchObject({ created_at: date, published_at: date })
})

test.each(['releases', 'tags', 'commits/abc123'])('propagates API failures from %s', async source => {
  respond('/repos/owner/repo/releases?per_page=100', [], {}, source === 'releases' ? 403 : 200)
  respond('/repos/owner/repo/tags?per_page=100', [{ name: '1.0.0', commit: { sha: 'abc123' } }], {}, source === 'tags' ? 403 : 200)
  if (source.startsWith('commits/')) {
    respond('/repos/owner/repo/' + source, {}, {}, 403)
  }
  await expect(latestRelease(client, info)).rejects.toMatchObject({ status: 403 })
})

test.each(['6', '6.4', '6.4.4'])('ignores @swift-%s tags and their published releases', async suffix => {
  const release = { tag_name: '1.3.0', body: 'Ordinary release notes' }
  lists([release, { tag_name: '9.0.0@swift-' + suffix, body: 'Toolchain release notes' }],
    tags(['1.0.0', '1.3.0', '9.0.0@swift-' + suffix]))
  expect(await latestRelease(client, info)).toEqual(release)
})

test('returns null when only toolchain-specific tags and releases exist', async () => {
  lists([{ tag_name: '1.2.0@swift-6' }], tags(['1.2.0@swift-6', '9.0.0@swift-5']))
  expect(await latestRelease(client, info)).toBeNull()
})

test.each([false, true])('ignores toolchain-specific release metadata for an ordinary alias on the same commit (prerelease: %s)', async prerelease => {
  lists([{ tag_name: 'v2.0.0@swift-6', prerelease, body: 'Toolchain release notes' }],
    ['v2.0.0@swift-6', '2.0.0'].map(name => ({ name, commit: { sha: 'abc123' } })))
  respond('/repos/owner/repo/commits/abc123', { commit: { committer: { date } } })
  expect(await latestRelease(client, info)).toMatchObject({ tag_name: '2.0.0', body: '' })
})
