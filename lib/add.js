const { markExistingPrivate, savePublicMetadata } = require('./package-visibility')
const { enqueue } = require('./add-queue')
const isRepositoryDenied = require('./repository-denylist')
const { lookupRepository, isProcessed } = require('./repository-cache')
const { refreshReadme } = require('./readme-cache')
const reusePackageSource = require('./package-source-cache')

module.exports = function (router) {
  router.get('/add', async function (req, res) {
    res.render('add', { title: 'Add a Swift Package' })
  })

  router.post('/add', async function (req, res, next) {
    let parsedUrl
    console.log('add: received add request', req.body && req.body.url)

    const onInvalidURL = function () {
      console.log('add: invalid URL', req.body && req.body.url)
      req.flash('error', 'Invalid GitHub URL')
      res.status(400)
      res.redirect('/add')
    }

    const onDeniedRepository = function () {
      req.flash('error', 'This repository is excluded from the registry')
      res.redirect('/add')
    }

    try {
      parsedUrl = new URL(req.body.url)
    } catch (err) {
      onInvalidURL()
      return
    }

    if (parsedUrl.hostname === 'github.com' || parsedUrl.hostname === 'swiftpackageregistry.com' || parsedUrl.hostname === 'swiftpkg.dev') {
      const fullName = parsedUrl.pathname.trim().replace('.git', '').replace(/^\/|\/$/g, '') // https://stackoverflow.com/a/3840645/193772
      console.log('add: parsed full name', fullName)
      if (fullName.split('/').length !== 2) {
        onInvalidURL()
        return
      }

      if (isRepositoryDenied(fullName)) {
        onDeniedRepository()
        return
      }

      const owner = fullName.split('/')[0]
      const repo = fullName.split('/')[1]

      let repository
      try {
        console.log('add: fetching repository', owner + '/' + repo)
        repository = await lookupRepository(router.db.Package, req.octokitWithPersonalAccessToken, owner, repo)
      } catch (err) {
        console.error('add: failed to fetch repository', owner + '/' + repo, err)
        req.flash('error', 'Unable to fetch repository')
        res.status(400)
        res.redirect('/add')
        return
      }

      if (isRepositoryDenied(repository.data.full_name)) {
        onDeniedRepository()
        return
      }

      if (repository.data.private) {
        try {
          await markExistingPrivate(router.db.Package, repository.data)
        } catch (err) {
          return next(err)
        }
        onInvalidURL()
        return
      }
      const etag = (repository.headers && repository.headers.etag) || null
      const [_package, created] = repository.cachedPackage
        ? [repository.cachedPackage, false]
        : await router.db.Package.findOrCreate({
          where: { github_id: repository.data.id },
          defaults: {
            github_id: repository.data.id,
            info: repository.data,
            repository_etag: etag
          }
        })

      if (!created && !repository.cachedPackage) {
        try {
          if (!await savePublicMetadata(_package, repository.data, req.octokitWithPersonalAccessToken, etag)) return onInvalidURL()
        } catch (err) {
          return next(err)
        }
      }
      let processed = isProcessed(_package)
      try {
        if (!processed) processed = await reusePackageSource(req.octokitWithPersonalAccessToken, _package)
        if (processed) await refreshReadme(req.octokitWithPersonalAccessToken, _package)
      } catch (err) {
        // README validation is independent of parser output. A transient
        // GitHub failure must not trigger an expensive rebuild as a fallback.
        console.error('Unable to refresh package documentation for', fullName, err)
        return next(err)
      }
      if (!processed) enqueue(req, _package)

      console.log('add: redirecting to package page', _package.info.full_name)
      res.redirect(_package.info.full_name)
    } else {
      onInvalidURL()
    }
  })
}
