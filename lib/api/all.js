const { publicPackageWhere } = require('../package-visibility')
module.exports = function (router) {
  router.get('/all.json', router.apicache('1 day'), async function (req, res) {
    router.db.Package.findAll({
      where: {
        ...publicPackageWhere(),
        processing: false
      }
    }).then(function (packages) {
      res.json(packages)
    })
  })
}
