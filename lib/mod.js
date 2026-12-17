const apicache = require('apicache')
const { randomBytes } = require('crypto')
const { searchWhere, InvalidSearchError } = require('./search')
const { enqueue, isQueued } = require('./add-queue')
const { skippedError } = require('./package-visibility')
const isRepositoryDenied = require('./repository-denylist')

// Avoid loading every package's README and manifest into the queue.
const attributes = ['id', 'github_id', 'info', 'processing', 'error']

function searchTerm (value) {
  return typeof value === 'string' ? value.trim() : ''
}

function canRetry (pkg) {
  const name = pkg.info ? pkg.info.full_name : pkg.full_name
  return name && pkg.error !== skippedError && !pkg.processing && !isQueued(pkg) &&
    !(pkg.info && pkg.info.private) && !isRepositoryDenied(name)
}

module.exports = function (router) {
  router.get('/mod', async function (req, res, next) {
    if (!req.user || !req.user.isMod) return res.redirect('/')

    const term = searchTerm(req.query.term)
    try {
      const where = searchWhere(router.db, term, { moderator: true })
      const order = [[router.db.sequelize.col('createdAt'), 'DESC']]
      const [processingPackages, allPackages] = await Promise.all([
        router.db.Package.findAll({ attributes, where: { processing: true }, order }),
        router.db.Package.findAll({ attributes, where, order })
      ])
      if (!req.session.modToken) req.session.modToken = randomBytes(32).toString('hex')
      res.render('mod', {
        processing_packages: processingPackages,
        all_packages: allPackages,
        term,
        canRetry,
        modToken: req.session.modToken
      })
    } catch (err) {
      if (err instanceof InvalidSearchError) {
        res.status(400)
        return res.render('mod', { term, searchError: err.message, processing_packages: [], all_packages: [] })
      }
      next(err)
    }
  })

  router.post('/mod/process', bulkAction('process'))
  router.post('/mod/delete', bulkAction('delete'))

  function bulkAction (action) {
    return async function (req, res, next) {
      if (action === 'delete' && !(req.user && req.user.isAdmin)) return res.sendStatus(403)
      if (!req.user || !req.user.isMod) return res.redirect('/')
      if (!req.session.modToken || req.session.modToken !== req.body.token) return res.sendStatus(403)

      try {
        const { ids } = req.body
        if (typeof ids !== 'string' || !/^[1-9]\d*(,[1-9]\d*)*$/.test(ids)) return res.sendStatus(400)
        const selected = ids.split(',').map(Number)
        if (selected.some(id => id > 2147483647)) return res.sendStatus(400)

        const term = searchTerm(req.body.term)
        const where = searchWhere(router.db, term, { moderator: true })
        where.id = selected
        if (action === 'delete') {
          const count = await router.db.Package.destroy({ where })
          if (count) apicache.clear()
          req.flash('mod', `Deleted ${count} package${count === 1 ? '' : 's'}.`)
        } else {
          const matches = await router.db.Package.findAll({ attributes, where })
          let count = 0
          for (const pkg of matches) {
            if (canRetry(pkg) && enqueue(req, pkg)) count++
          }
          req.flash('mod', `Queued ${count} package${count === 1 ? '' : 's'} for processing.`)
        }
        res.redirect(term ? '/mod?term=' + encodeURIComponent(term) : '/mod')
      } catch (err) {
        if (err instanceof InvalidSearchError) return res.sendStatus(400)
        next(err)
      }
    }
  }
}
