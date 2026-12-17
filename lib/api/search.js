const { searchPackages } = require('../search')

module.exports = function (router) {
  router.get('/search.json', async function (req, res, next) {
    try {
      await router.responseCache.send(req, res, {
        ttl: 5 * 60 * 1000,
        generate: async () => JSON.stringify(await searchPackages(router.db, req.query))
      })
    } catch (error) {
      next(error)
    }
  })
}
