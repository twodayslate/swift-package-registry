const { publicPackageWhere } = require('../package-visibility')
module.exports = function (router) {
  async function * packages () {
    let lastId
    let separator = ''
    yield '['
    while (true) {
      const rows = await router.db.Package.findAll({
        where: {
          ...publicPackageWhere(),
          processing: false,
          ...(lastId === undefined ? {} : { id: { [router.db.Sequelize.Op.gt]: lastId } })
        },
        order: [['id', 'ASC']],
        limit: 100,
        raw: true
      })
      for (const pkg of rows) {
        yield separator + JSON.stringify(pkg)
        separator = ','
      }
      if (rows.length < 100) break
      lastId = rows[rows.length - 1].id
    }
    yield ']'
  }

  router.get('/all.json', async function (req, res, next) {
    try {
      await router.responseCache.send(req, res, {
        ttl: 24 * 60 * 60 * 1000,
        key: '/all.json',
        memory: false,
        stream: true,
        generate: packages
      })
    } catch (error) {
      next(error)
    }
  })
}
