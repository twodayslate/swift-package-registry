const { parseDocument, DomUtils } = require('htmlparser2')
const render = require('dom-serializer').default

// A srcset URL can contain commas (notably data URLs). Descriptors end at
// the next comma outside parentheses; splitting the attribute on commas
// would corrupt those URLs.
function rewriteSrcset (srcset, resolve) {
  let result = ''
  let index = 0
  while (index < srcset.length) {
    const start = index
    while (index < srcset.length && /[\s,]/.test(srcset[index])) index++
    result += srcset.slice(start, index)
    const urlStart = index
    while (index < srcset.length && !/\s/.test(srcset[index])) index++
    const candidate = srcset.slice(urlStart, index)
    const url = candidate.replace(/,+$/, '')
    result += resolve(url, true) + candidate.slice(url.length)
    if (candidate.endsWith(',')) continue

    const descriptorStart = index
    let parentheses = 0
    while (index < srcset.length) {
      const character = srcset[index++]
      if (character === '(') parentheses++
      if (character === ')') parentheses--
      if (character === ',' && parentheses === 0) break
    }
    result += srcset.slice(descriptorStart, index)
  }
  return result
}

module.exports = function rewriteReadmeUrls (html, repository, ref, { attachmentUrls = [] } = {}) {
  const document = parseDocument(html)
  const elements = DomUtils.findAll(() => true, document.children)
  // GitHub's rendered README response includes its repository-relative path,
  // including READMEs found in docs/ or .github/.
  const readme = elements.find(element => element.attribs.id === 'readme' && element.attribs['data-path'])
  const readmePath = readme ? readme.attribs['data-path'] : 'README.md'
  const encodedRef = encodeURIComponent(ref)
  const base = new URL(encodedRef + '/' + readmePath.split('/').map(encodeURIComponent).join('/'), 'https://readme.invalid/')
  const repositoryUrl = (repository.html_url || 'https://github.com/' + repository.full_name).replace(/\/$/, '')
  const blob = repositoryUrl + '/blob'
  const raw = repositoryUrl + '/raw'
  const attachments = new Map(attachmentUrls.map(url => [new URL(url).pathname.split('/').pop().toLowerCase(), url]))

  function resolve (value, image = false) {
    const url = value.trim()
    if (!url || url.startsWith('#')) return value
    if (image && url.startsWith('https://private-user-images.githubusercontent.com/')) {
      const id = new URL(url).pathname.match(/\d+-([a-f\d-]{36})\./i)?.[1]
      if (id && attachments.has(id.toLowerCase())) return attachments.get(id.toLowerCase())
    }

    // GitHub file-page URLs are also common in image markup. Use their own
    // repository and ref, which may differ from the README's.
    const githubPath = /^\/[^/]+\/[^/]+\/(?:blob|raw|tree)\//.test(url)
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url) || githubPath) {
      try {
        const absolute = new URL(url, 'https://github.com')
        if (image && absolute.hostname === 'github.com' && /^https?:$/.test(absolute.protocol)) {
          const rawPath = absolute.pathname.replace(/^(\/[^/]+\/[^/]+)\/blob\//, '$1/raw/')
          if (rawPath !== absolute.pathname) {
            absolute.pathname = rawPath
            return absolute.href
          }
        }
        return githubPath ? absolute.href : value
      } catch {
        return value
      }
    }

    // GitHub supports ../other-branch/file from a root README. Include the ref
    // in relative resolution, while leading / explicitly uses the repo root.
    // Resolve on a separate origin so paths cannot escape the repository.
    try {
      const resolved = new URL(url, base)
      return (image ? raw : blob) + (url.startsWith('/') ? '/' + encodedRef : '') + resolved.pathname + resolved.search + resolved.hash
    } catch {
      return value
    }
  }

  for (const element of elements) {
    const original = element.attribs.src
    if (element.name === 'img' && original?.startsWith('https://camo.githubusercontent.com/')) {
      const canonical = element.attribs['data-canonical-src']
      // HTTPS originals avoid persisting GitHub proxy signatures indefinitely.
      // HTTP originals retain GitHub's HTTPS proxy to avoid mixed content.
      if (canonical?.startsWith('https://')) element.attribs.src = canonical
    }
    for (const attribute of ['href', 'src', 'poster']) {
      if (element.attribs[attribute] !== undefined) {
        element.attribs[attribute] = resolve(element.attribs[attribute], attribute !== 'href')
      }
    }
    if (['img', 'source'].includes(element.name) && element.attribs.srcset !== undefined) {
      element.attribs.srcset = rewriteSrcset(element.attribs.srcset, resolve)
    }
    if (element.name === 'img' && original !== element.attribs.src &&
      element.parent?.name === 'a' && element.parent.attribs.href === original) {
      element.parent.attribs.href = element.attribs.src
    }
  }
  return render(document, { encodeEntities: 'utf8' })
}
