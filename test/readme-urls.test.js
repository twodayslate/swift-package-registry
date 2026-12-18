const { parseDocument, DomUtils } = require('htmlparser2')
const rewriteReadmeUrls = require('../lib/readme-urls')

const repository = { full_name: 'apple/container', html_url: 'https://github.com/apple/container' }
const raw = repository.html_url + '/raw/1.7.1/'
const blob = repository.html_url + '/blob/1.7.1/'

function elements (html) {
  return DomUtils.findAll(() => true, parseDocument(html).children)
}

function image (src, ref = '1.7.1') {
  return elements(rewriteReadmeUrls('<img src="' + src + '">', repository, ref))[0].attribs.src
}

test('resolves the apple/container logo and movie from GitHub-rendered HTML', () => {
  const html = `<div id="readme" class="md" data-path="README.md"><article>
    <h1><a href="./assets/Containerization-Logo.png"><img alt="Containerization logo" src="./assets/Containerization-Logo.png" width="70" valign="middle"></a> container</h1>
    <img src="./docs/assets/landing-movie.gif" alt="introductory movie showing some basic commands" data-animated-image="" style="max-width: 100%;">
  </article></div>`
  const result = elements(rewriteReadmeUrls(html, repository, '1.7.1'))
  expect(result.filter(element => element.name === 'img').map(element => element.attribs)).toEqual([
    { alt: 'Containerization logo', src: raw + 'assets/Containerization-Logo.png', width: '70', valign: 'middle' },
    { src: raw + 'docs/assets/landing-movie.gif', alt: 'introductory movie showing some basic commands', 'data-animated-image': '', style: 'max-width: 100%;' }
  ])
  expect(result.find(element => element.name === 'a').attribs.href).toBe(blob + 'assets/Containerization-Logo.png')
})

test.each([
  ['./assets/logo.png', 'assets/logo.png'],
  ['assets/logo.png', 'assets/logo.png'],
  ['/assets/logo.png', 'assets/logo.png'],
  ['./docs/../assets/logo.png', 'assets/logo.png'],
  ['./assets/logo.png?raw=true&amp;size=2#preview', 'assets/logo.png?raw=true&size=2#preview'],
  ['./assets/logo%20dark.png', 'assets/logo%20dark.png'],
  ['./assets/logo dark.png', 'assets/logo%20dark.png'],
  ['./assets/日本語.svg', 'assets/%E6%97%A5%E6%9C%AC%E8%AA%9E.svg']
])('resolves repository image path %s', (src, path) => {
  expect(image(src)).toBe(raw + path)
})

test.each(['docs/README.md', '.github/README.md', 'Documentation/Getting Started/README.md'])('resolves images relative to %s', path => {
  const html = `<div id="readme" data-path="${path}"><img src="images/local.png"><img src="../shared.png"><img src="/assets/root.png"><a href="guide.md#usage">Guide</a></div>`
  const result = elements(rewriteReadmeUrls(html, repository, '1.7.1'))
  const directory = path.slice(0, path.lastIndexOf('/') + 1).replace(' ', '%20')
  const parent = directory.slice(0, directory.slice(0, -1).lastIndexOf('/') + 1)
  expect(result.filter(element => element.name === 'img').map(element => element.attribs.src)).toEqual([
    raw + directory + 'images/local.png', raw + parent + 'shared.png', raw + 'assets/root.png'
  ])
  expect(result.find(element => element.name === 'a').attribs.href).toBe(blob + directory + 'guide.md#usage')
})

test('encodes the selected ref as a single path component', () => {
  expect(image('./logo.png', 'feature/readme#2?preview')).toBe(repository.html_url + '/raw/feature%2Freadme%232%3Fpreview/logo.png')
})

test('resolves branch-relative paths such as PromiseKit’s logo', () => {
  const metadata = { full_name: 'mxcl/PromiseKit', html_url: 'https://github.com/mxcl/PromiseKit' }
  expect(rewriteReadmeUrls('<img src="../gh-pages/public/img/logo-tight.png">', metadata, '8.2.0'))
    .toBe('<img src="https://github.com/mxcl/PromiseKit/raw/gh-pages/public/img/logo-tight.png">')
})

test('replaces stale Camo URLs with their HTTPS originals and updates image links', () => {
  const html = '<a href="https://camo.githubusercontent.com/old/badge"><img src="https://camo.githubusercontent.com/old/badge" data-canonical-src="https://img.shields.io/badge/swift-6-orange"></a>'
  const result = elements(rewriteReadmeUrls(html, repository, '1.7.1'))
  expect(result.find(element => element.name === 'img').attribs.src).toBe('https://img.shields.io/badge/swift-6-orange')
  expect(result.find(element => element.name === 'a').attribs.href).toBe('https://img.shields.io/badge/swift-6-orange')
})

test('retains Camo for HTTP originals', () => {
  const html = '<img src="https://camo.githubusercontent.com/current/badge" data-canonical-src="http://example.com/badge">'
  expect(elements(rewriteReadmeUrls(html, repository, '1.7.1'))[0].attribs.src).toBe('https://camo.githubusercontent.com/current/badge')
})

test('restores original attachment links without retaining temporary download tokens', () => {
  const attachment = 'https://github.com/user-attachments/assets/838fcd55-05c7-4efd-a4c0-fda3c9b214eb'
  const signed = 'https://private-user-images.githubusercontent.com/1290461/658067168-838fcd55-05c7-4efd-a4c0-fda3c9b214eb.png?jwt=expired'
  const html = `<a href="${signed}"><img src="${signed}"></a>`
  const result = elements(rewriteReadmeUrls(html, repository, '1.7.1', { attachmentUrls: [attachment] }))
  expect(result.map(element => element.attribs.src || element.attribs.href)).toEqual([attachment, attachment])
})

test('supports repository metadata without html_url and trims its trailing slash', () => {
  for (const metadata of [{ full_name: repository.full_name }, { ...repository, html_url: repository.html_url + '/' }]) {
    expect(rewriteReadmeUrls('<img src="logo.png">', metadata, 'main')).toBe('<img src="https://github.com/apple/container/raw/main/logo.png">')
  }
})

test.each([
  'https://example.com/logo.png?x=1&y=2#dark',
  'http://example.com/logo.png',
  '//cdn.example.com/logo.png',
  'data:image/svg+xml;base64,PHN2Zz4=',
  'https://raw.githubusercontent.com/other/repo/main/logo.svg',
  'https://user-images.githubusercontent.com/123/logo.png',
  'https://github.com/other/repo/raw/main/logo.svg',
  '#logo',
  ''
])('preserves existing image URL %s', src => {
  expect(image(src)).toBe(src)
})

test.each([
  ['https://github.com/other/repo/blob/main/logo.png?raw=true#dark', 'https://github.com/other/repo/raw/main/logo.png?raw=true#dark'],
  ['//github.com/other/repo/blob/main/logo.png', 'https://github.com/other/repo/raw/main/logo.png'],
  ['/other/repo/blob/main/logo.png', 'https://github.com/other/repo/raw/main/logo.png'],
  ['/other/repo/raw/main/logo.png', 'https://github.com/other/repo/raw/main/logo.png']
])('uses raw assets for GitHub image URL %s', (src, expected) => {
  expect(image(src)).toBe(expected)
})

test('preserves external links and local fragments while resolving file links', () => {
  const urls = ['#usage', '#', '', 'https://example.com/guide', '//example.com/guide', 'mailto:hello@example.com', 'tel:+123', '/other/repo/blob/main/guide.md', './guide.md#usage', 'docs/guide.md']
  const html = urls.map(url => `<a href="${url}">Link</a>`).join('')
  const result = elements(rewriteReadmeUrls(html, repository, '1.7.1'))
  expect(result.map(element => element.attribs.href)).toEqual([
    ...urls.slice(0, 7), 'https://github.com/other/repo/blob/main/guide.md', blob + 'guide.md#usage', blob + 'docs/guide.md'
  ])
})

test('handles HTML attribute syntax without changing examples, comments or unrelated attributes', () => {
  const html = `<IMG SRC = './logo.png' alt="logo" data-src="./lazy.png"><img src=assets/unquoted.png>
    <!-- <img src="./comment.png"> --><pre><code>&lt;img src="./example.png"&gt;</code></pre>`
  const result = rewriteReadmeUrls(html, repository, '1.7.1')
  expect(elements(result).filter(element => element.name === 'img').map(element => element.attribs)).toEqual([
    { src: raw + 'logo.png', alt: 'logo', 'data-src': './lazy.png' }, { src: raw + 'assets/unquoted.png' }
  ])
  expect(result).toContain('<!-- <img src="./comment.png"> -->')
  expect(result).toContain('&lt;img src="./example.png"&gt;')
})

test('resolves responsive and video images, preserving srcset descriptors and data URLs', () => {
  const html = '<picture><source srcset="./dark.png 1x, /dark@2x.png 2x"><img src="./light.png" srcset="data:image/png;base64,AAAA 1x, ./large.png 2x, //cdn.example.com/huge.png 3x"></picture><video poster="./poster.jpg"></video>'
  const result = elements(rewriteReadmeUrls(html, repository, '1.7.1'))
  expect(result.find(element => element.name === 'source').attribs.srcset).toBe(raw + 'dark.png 1x, ' + raw + 'dark@2x.png 2x')
  expect(result.find(element => element.name === 'img').attribs.srcset).toBe('data:image/png;base64,AAAA 1x, ' + raw + 'large.png 2x, //cdn.example.com/huge.png 3x')
  expect(result.find(element => element.name === 'video').attribs.poster).toBe(raw + 'poster.jpg')
})

test.each([
  ['', ''],
  ['small.png, large.png 2x', raw + 'small.png, ' + raw + 'large.png 2x'],
  ['small.png 400w, large.png 800w', raw + 'small.png 400w, ' + raw + 'large.png 800w'],
  ['data:image/svg+xml,%3Csvg,%3E, large.png 2x', 'data:image/svg+xml,%3Csvg,%3E, ' + raw + 'large.png 2x'],
  ['  , small.png 1x, ', '  , ' + raw + 'small.png 1x, ']
])('resolves srcset %s', (srcset, expected) => {
  const html = `<img srcset="${srcset}">`
  expect(elements(rewriteReadmeUrls(html, repository, '1.7.1'))[0].attribs.srcset).toBe(expected)
})

test('rewriting is idempotent', () => {
  const html = '<a href="docs/guide.md">Guide</a><img src="logo.png" srcset="logo.png 1x, logo@2x.png 2x">'
  const rewritten = rewriteReadmeUrls(html, repository, '1.7.1')
  expect(rewriteReadmeUrls(rewritten, repository, '1.7.1')).toBe(rewritten)
})
