const { publicPackageWhere } = require('./package-visibility')
module.exports = function (router) {
  router.get('/all', router.apicache('1 day'), async function (req, res) {
    const packages = await router.db.Package.findAll({
      where: {
        ...publicPackageWhere(),
        processing: false
      }
    })
    req.robot.log.info('Rendering all packages')
    res.render('packages', { title: 'All', heading: 'All Swift Packages', packages })
  })
}
