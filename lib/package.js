const { markExistingPrivate, savePublicMetadata } = require('./package-visibility')
const isRepositoryDenied = require('./repository-denylist')
const { enqueue } = require('./add-queue')
const { lookupRepository } = require('./repository-cache')
const { parseTag } = require('./swift-package-version')
const { refreshReadme } = require('./readme-cache')

module.exports = function (router) {
  router.get('/:owner/:repo', async function (req, res) {
    const fullName = req.params.owner + '/' + req.params.repo
    const onDeniedRepository = function () {
      res.status(404)
      req.flash('warning', 'This repository is excluded from the registry')
      res.render('404')
    }

    if (isRepositoryDenied(fullName)) {
      onDeniedRepository()
      return
    }

    return lookupRepository(router.db.Package, req.octokitWithPersonalAccessToken, req.params.owner, req.params.repo).then(async function (repository) {
      if (!repository || !repository.data || repository.data.private) {
        if (repository && repository.data && repository.data.private) await markExistingPrivate(router.db.Package, repository.data)
        res.status(404)
        req.flash('warning', 'This is not a GitHub repository!')
        res.render('404')
        return
      }

      if (isRepositoryDenied(repository.data.full_name)) {
        onDeniedRepository()
        return
      }

      if (repository.data.full_name !== fullName) {
        // this repository was renamed so go to the real one
        res.redirect('/' + repository.data.full_name)
        return
      }

      try {
        const etag = (repository.headers && repository.headers.etag) || null
        const [_package, created] = repository.cachedPackage
          ? [repository.cachedPackage, false]
          : await router.db.Package.findOrCreate({
            where: {
              github_id: repository.data.id
            },
            defaults: {
              github_id: repository.data.id,
              info: repository.data,
              repository_etag: etag
            }
          })
        if (created) {
          enqueue(req, _package)
        } else if (!repository.cachedPackage && !await savePublicMetadata(_package, repository.data, req.octokitWithPersonalAccessToken, etag)) {
          res.status(404)
          return res.render('404')
        }
        if (!created && !_package.processing) {
          try {
            await refreshReadme(req.octokitWithPersonalAccessToken, _package)
          } catch (err) {
            console.error('README refresh failed for', fullName, err)
          }
        }

        let title = repository.data.name
        if (_package.description) {
          title = _package.description.name
        }

        const version = parseTag(_package.latest_release?.tag_name)?.version
        res.render('package', { repository: repository.data, package: _package, title, version })
      } catch (err) {
        res.status(500)
        req.flash('err_message', err.message)
        req.flash('err', err)
        res.render('500')
      }
    }).catch(function (err) {
      if (err.status === 404) {
        res.status(404)
        req.flash('warning', 'This is not a GitHub repository!')
        res.render('404')
        return
      }
      res.status(500)
      req.flash('err_message', err.message)
      req.flash('err', err)
      res.render('500')
    })
  })
}
