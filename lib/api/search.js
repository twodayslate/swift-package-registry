const { searchPage, searchPackages, InvalidSearchError } = require('../search')

module.exports = function (router) {
  router.get('/search.json', async function (req, res, next) {
    try {
      const page = searchPage(req.query)
      const url = number => page.url('/search.json', number)
      res.set('X-Page', String(page.number))
      res.set('X-Per-Page', String(page.perPage))
      await router.responseCache.send(req, res, {
        ttl: 5 * 60 * 1000,
        // Never serve an unpaginated file left over from an earlier release.
        key: 'paged:' + url(page.number),
        generate: async () => {
          const { packages, hasNext } = await searchPackages(router.db, page)
          return { body: JSON.stringify(packages), hasNext }
        },
        onPage (hasNext) {
          const links = []
          if (page.number > 1) links.push(`<${url(page.number - 1)}>; rel="prev"`)
          if (hasNext) links.push(`<${url(page.number + 1)}>; rel="next"`)
          if (links.length) res.set('Link', links.join(', '))
          else res.removeHeader('Link')
        }
      })
    } catch (error) {
      if (error instanceof InvalidSearchError) return res.status(400).json({ error: error.message })
      next(error)
    }
  })
}
