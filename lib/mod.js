const { randomBytes } = require('crypto')
const { searchWhere, InvalidSearchError } = require('./search')
const { enqueue, isQueued } = require('./add-queue')
const { skippedError } = require('./package-visibility')
const isRepositoryDenied = require('./repository-denylist')
const duplicatePackages = require('./duplicate-packages')

// Avoid loading every package's README and manifest into the queue.
const attributes = ['id', 'github_id', 'info', 'processing', 'error']
const tabPaths = { all: '/mod', processing: '/mod/processing', duplicates: '/mod/duplicates' }

function searchTerm (value) {
  return typeof value === 'string' ? value.trim() : ''
}

function canRetry (pkg) {
  const name = pkg.info ? pkg.info.full_name : pkg.full_name
  return name && pkg.error !== skippedError && !pkg.processing && !isQueued(pkg) &&
    !(pkg.info && pkg.info.private) && !isRepositoryDenied(name)
}

function tabWhere (db, tab, term) {
  const where = searchWhere(db, term, { moderator: true })
  return tab === 'processing' ? { [db.Sequelize.Op.and]: [where, { processing: true }] } : where
}

function navigation (tab, term) {
  return { tab, term, tabPath: tabPaths[tab] }
}

module.exports = function (router) {
  router.get('/mod', packageList('all'))
  router.get('/mod/processing', packageList('processing'))

  router.get('/mod/duplicates', async function (req, res, next) {
    if (!req.user || !req.user.isMod) return res.redirect('/')

    const term = searchTerm(req.query.term)
    const data = { ...navigation('duplicates', term), title: 'Duplicate Swift Packages', groups: [] }
    try {
      const where = tabWhere(router.db, 'duplicates', term)
      let groups = await duplicatePackages(router.db.Package)
      if (term && groups.length) {
        // Search only duplicate records, then retain each complete matching
        // group so a search on one record's error still shows its counterparts.
        where.id = Array.from(new Set(groups.flatMap(group => group.packages.map(pkg => pkg.id))))
        const matches = await router.db.Package.findAll({ attributes: ['id'], where, raw: true })
        const ids = new Set(matches.map(pkg => pkg.id))
        groups = groups.filter(group => group.packages.some(pkg => ids.has(pkg.id)))
      }
      res.render('mod-duplicates', { ...data, groups })
    } catch (err) {
      if (err instanceof InvalidSearchError) {
        res.status(400)
        return res.render('mod-duplicates', { ...data, searchError: err.message })
      }
      next(err)
    }
  })

  router.post('/mod/process', bulkAction('process'))
  router.post('/mod/delete', bulkAction('delete'))

  function packageList (tab) {
    return async function (req, res, next) {
      if (!req.user || !req.user.isMod) return res.redirect('/')

      const term = searchTerm(req.query.term)
      const data = navigation(tab, term)
      try {
        const where = tabWhere(router.db, tab, term)
        const order = [[router.db.sequelize.col('createdAt'), 'DESC']]
        const packages = await router.db.Package.findAll({ attributes, where, order })
        if (!req.session.modToken) req.session.modToken = randomBytes(32).toString('hex')
        res.render('mod', { ...data, packages, canRetry, modToken: req.session.modToken })
      } catch (err) {
        if (err instanceof InvalidSearchError) {
          res.status(400)
          return res.render('mod', { ...data, searchError: err.message, packages: [] })
        }
        next(err)
      }
    }
  }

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

        const tab = req.body.tab || 'all'
        if (!['all', 'processing'].includes(tab)) return res.sendStatus(400)
        const term = searchTerm(req.body.term)
        const where = tabWhere(router.db, tab, term)
        where.id = selected
        if (action === 'delete') {
          const count = await router.db.Package.destroy({ where })
          req.flash('mod', `Deleted ${count} package${count === 1 ? '' : 's'}.`)
        } else {
          const matches = await router.db.Package.findAll({ attributes, where })
          let count = 0
          for (const pkg of matches) {
            if (canRetry(pkg) && enqueue(req, pkg)) count++
          }
          req.flash('mod', `Queued ${count} package${count === 1 ? '' : 's'} for processing.`)
        }
        res.redirect(tabPaths[tab] + (term ? '?term=' + encodeURIComponent(term) : ''))
      } catch (err) {
        if (err instanceof InvalidSearchError) return res.sendStatus(400)
        next(err)
      }
    }
  }
}
