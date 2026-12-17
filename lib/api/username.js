const { publicPackageWhere } = require('../package-visibility')
module.exports = function (router) {
  router.get('/:owner.json', async function (req, res) {
    var myPackage = await router.db.Package.findAll({
      where: {
        ...publicPackageWhere(),
        'info.owner.login': req.params.owner
      }
    })
    res.json(myPackage)
  })
}
