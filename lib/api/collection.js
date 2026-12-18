const { publicPackageWhere } = require('../package-visibility')
const { convert } = require('html-to-text')
const semver = require('semver')
const dateFormat = require('dateformat').default

module.exports = function (router) {
  function mapPackages (packages) {
    return packages.map(myPackage => {
      // will use 0.0.0 if can't parse semversion
      var version = '0.0.0'
      if (myPackage.latest_release) {
        const newVer = semver.clean(myPackage.latest_release.tag_name.toLowerCase().replace('version', ''))
        if (newVer) {
          version = newVer
        }
      }

      var ans = {
        url: myPackage.info.git_url.replace('git://', 'https://'),
        versions: [
          {
            version: version,
            summary: convert(myPackage.latest_release.body),
            manifests: {
              [myPackage.description.tools_version]: {
                toolsVersion: myPackage.description.tools_version,
                packageName: myPackage.description.name,
                targets: myPackage.description.targets,
                products: myPackage.description.products
              }
            },
            defaultToolsVersion: myPackage.description.tools_version,
            createdAt: dateFormat(myPackage.latest_release.created_at, 'isoDateTime')
          }
        ]
      }
      if (myPackage.info.description) {
        ans.summary = myPackage.info.description
      }
      return ans
    })
  }

  async function generateCollection (owner) {
    const packages = await router.db.Package.findAll({
      where: {
        ...publicPackageWhere(),
        processing: false,
        latest_release: {
          [router.db.Sequelize.Op.not]: null
        },
        error: null,
        description: {
          [router.db.Sequelize.Op.not]: null
        },
        ...(owner ? { 'info.owner.login': owner } : {}),
        'description.tools_version': {
          [router.db.Sequelize.Op.not]: null
        }
      },
      ...(owner ? {} : { order: [['info.stargazers_count', 'DESC']], limit: 1000 }),
      attributes: ['info', 'latest_release', 'description'],
      raw: true
    })

    // format https://github.com/apple/swift-package-manager/blob/main/Sources/PackageCollectionsModel/Formats/v1.md
    return JSON.stringify({
      overview: owner
        ? 'A collection of ' + owner + "'s Swift packages on the Swift Package Registry"
        : 'A collection of the top 1000 Swift packages on the Swift Package Registry',
      formatVersion: '1.0',
      name: owner ? owner + "'s packages from the Swift Package Registry" : 'Top 1000 Packages from the Swift Package Registry',
      generatedBy: { name: 'The Swift Package Registry' },
      keywords: owner ? ['swift package registry', owner] : ['swift package registry'],
      packages: mapPackages(packages),
      // 2020-10-22T06:03:52Z format
      generatedAt: dateFormat((new Date()).toISOString(), 'isoDateTime')
    })
  }

  function collectionRoute (hours) {
    return async function (req, res, next) {
      try {
        await router.responseCache.send(req, res, {
          ttl: hours * 60 * 60 * 1000,
          key: req.path,
          generate: () => generateCollection(req.params.owner)
        })
      } catch (error) {
        next(error)
      }
    }
  }

  router.get('/collection.json', collectionRoute(12))
  router.get('/:owner/collection.json', collectionRoute(6))
}
