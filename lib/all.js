const { publicPackageWhere } = require('./package-visibility')
module.exports = function (router) {
  router.get('/all', router.apicache('1 day'), async function (req, res) {
    router.db.Package.findAll({
      where: {
        ...publicPackageWhere(),
        processing: false
      }
    }).then(function (packages) {
      req.robot.log('user', req.user)
      res.render('packages', { title: 'All', heading: 'All Swift Packages', packages: packages })
    })
  })
}
