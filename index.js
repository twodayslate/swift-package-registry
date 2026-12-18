const express = require('express')
const session = require('express-session')
const partials = require('express-partials')
const oauth = require('./lib/oauth')
const bodyParser = require('body-parser')
const { Octokit } = require('@octokit/rest')
const { enqueue } = require('./lib/add-queue')
const isRepositoryDenied = require('./lib/repository-denylist')
const { publicPackageWhere, markExistingPrivate, savePublicMetadata } = require('./lib/package-visibility')
const initializeDatabase = require('./lib/initialize-database')
const path = require('path')
const apicache = require('apicache')
const jsonCache = require('./lib/json-cache')
const latestRelease = require('./lib/latest-release')

/**
 * This is the main entrypoint to your Probot app
 * @param {import('probot').Application} app
 */
module.exports = async (app, options = {}) => {
  // Your code here
  app.log.info('Yay, the app was loaded!')

  const db = require('./models')
  try {
    await db.sequelize.authenticate()
    app.log.info('Connection has been established successfully.')
  } catch (error) {
    app.log.info('Unable to connect to the database:', error)
    console.log(error)
  }
  app.log.info('authenticated')
  const initialization = await initializeDatabase(db)
  if (initialization.backupTable) {
    app.log.info(`Archived ${initialization.removeCount} duplicate packages in ${initialization.backupTable}`)
  }
  app.log.info('synced')

  if (process.env.REPROCESS_ALL === 'True') {
    app.log.info('Reporecessing all packages')
    db.Package.update(
      {
        processing: true
      },
      {
        where: {}
      }
    )
      .then(function (rows) {
        console.log('modified', rows)
      })
      .catch(function (err) {
        console.log('caught an error', err)
      })
  }

  const expressApp = express()
  expressApp.use(express.static(path.join(__dirname, 'public')))
  // Keep browser dependencies in the lockfile alongside the server packages.
  const vendor = (url, directory) => expressApp.use(url, express.static(path.join(__dirname, 'node_modules', directory)))
  vendor('/vendor/bootstrap', 'bootstrap/dist')
  vendor('/vendor/fontawesome', '@fortawesome/fontawesome-free')
  vendor('/vendor/github-markdown', 'github-markdown-css')
  vendor('/vendor/clipboard', 'clipboard/dist')
  vendor('/vendor/github-buttons', 'github-buttons/dist')
  expressApp.db = db
  expressApp.apicache = apicache.middleware

  // Public JSON routes only need stored package data, not sessions or GitHub.
  const api = express.Router()
  api.db = db
  api.responseCache = jsonCache
  require('./lib/api/collection')(api)
  require('./lib/api/search')(api)
  require('./lib/api/all')(api)
  require('./lib/api/package')(api)
  require('./lib/api/username')(api)
  expressApp.use(api)

  expressApp.set('views', path.join(__dirname, 'views'))
  expressApp.set('view engine', 'ejs')
  expressApp.use(
    session({ secret: 'keyboard cat', resave: false, saveUninitialized: true })
  )
  expressApp.use(partials())
  expressApp.use(require('connect-flash')())
  // Select All can exceed the default 100 KB when commas are URL-encoded.
  expressApp.post(['/mod/process', '/mod/delete'], bodyParser.urlencoded({ extended: false, limit: '2mb' }))
  expressApp.use(bodyParser.urlencoded({ extended: true }))
  expressApp.use(bodyParser.json())

  expressApp.use(async (req, res, next) => {
    console.log('setting robot', req.url)
    req.robot = app

    const personalAccess = new Octokit({
      auth: process.env.GITHUB_PERSONAL_ACCESS_TOKEN
    })
    req.octokitWithPersonalAccessToken = personalAccess

    const octokit = await app.auth()
    req.octokit = octokit
    const { data } = await octokit.rest.apps.getAuthenticated()

    req.whoami = data
    res.locals.whoami = data
    res.locals.req = req
    res.locals.flash = req.flash()

    res.locals.packageCount = await db.Package.count({
      where: { ...publicPackageWhere(), processing: false, error: null }
    })

    next()
  })

  oauth(expressApp)
  require('./lib/index')(expressApp)
  require('./lib/about')(expressApp)
  require('./lib/add')(expressApp)
  require('./lib/all')(expressApp)
  // Register moderator pages before the catch-all /:owner/:repo package route.
  require('./lib/mod')(expressApp)
  require('./lib/package')(expressApp)
  require('./lib/search')(expressApp)
  require('./lib/delete')(expressApp)

  expressApp.get('/whoami', async function (req, res) {
    const octokit = await app.auth()
    const { data } = await octokit.rest.apps.getAuthenticated()
    const response = data
    response.process = { version: process.version }
    const { version } = require('./package.json')
    response.version = version
    res.json(response)
  })

  expressApp.get('/mod/cache/performance', async function (req, res) {
    if (!req.user || !req.user.isMod) {
      res.redirect('/')
      return
    }
    res.json(apicache.getPerformance())
  })

  expressApp.get('/mod/cache/index', async function (req, res) {
    if (!req.user || !req.user.isMod) {
      res.redirect('/')
      return
    }
    res.json(apicache.getIndex())
  })

  require('./lib/userAllPackage')(expressApp)

  if (options.addHandler) {
    // Probot 14 uses native HTTP handlers. Express owns each non-webhook
    // response, including asynchronous rendering and its final 404 handler.
    options.addHandler((req, res) => {
      expressApp(req, res)
      return true
    })
  } else if (options.getRouter) {
    options.getRouter('/').use(expressApp)
  }

  var removeIsInstall = function (repo) {
    db.Package.findOne({
      where: {
        github_id: repo.id
      }
    })
      .then(function (_package) {
        _package.is_installed = false
        _package.save()
      })
      .catch(() => {})
  }

  var addRepo = async function (context, repo) {
    if (repo.private) return markExistingPrivate(db.Package, repo)
    if (isRepositoryDenied(repo.full_name)) {
      return
    }
    const owner = repo.full_name.split('/')[0]
    const name = repo.full_name.split('/')[1]

    const release = await latestRelease(context.octokit, repo)
    const ref = release ? release.tag_name : repo.default_branch

    var pkg
    try {
      var { data } = await context.octokit.rest.repos.getContent({
        owner,
        repo: name,
        path: 'Package.swift',
        ref
      })
      pkg = data
    } catch (err) {
      return
    }

    if (pkg) {
      const { data: info } = await context.octokit.rest.repos.get({
        owner,
        repo: name
      })

      if (info && info.private) return markExistingPrivate(db.Package, info)
      if (!info || String(info.id) !== String(repo.id) || isRepositoryDenied(info.full_name)) {
        return
      }

      const [_package] = await db.Package.findOrCreate({
        where: { github_id: repo.id },
        defaults: {
          github_id: repo.id,
          info: info
        }
      })

      if (!await savePublicMetadata(_package, info, context.octokit)) return
      _package.is_installed = true
      await _package.save({ fields: ['is_installed'] })

      enqueue(context, _package, { rerunIfRunning: true })
    }
  }

  async function addRepos (context, repositories) {
    for (const repo of repositories) {
      try {
        await addRepo(context, repo)
      } catch (err) {
        app.log.error({ err, repository: repo.full_name }, 'Failed to import repository')
      }
    }
  }

  app.on('installation', async (context) => {
    const payload = context.payload
    app.log.info('An installation was ', payload.action)

    if (payload.action === 'created') {
      await addRepos(context, payload.repositories)
    } else if (payload.action === 'deleted') {
      payload.repositories.forEach(async function (repo) {
        removeIsInstall(repo)
      })
    }
  })

  app.on('installation_repositories', async (context) => {
    const payload = context.payload
    if (!payload) {
      return
    }
    if (payload.repositories_added) {
      await addRepos(context, payload.repositories_added)
    }
    if (payload.repositories_removed) {
      payload.repositories_removed.forEach(function (repo) {
        removeIsInstall(repo)
      })
    }
  })

  app.on(['release', 'public', 'repository.created'], async (context) => {
    const payload = context.payload
    if (!payload) {
      return
    }

    if (!payload.repository) {
      return
    }

    await addRepo(context, payload.repository)
  })

  var updateRepoInfo = async function (context, repo) {
    if (isRepositoryDenied(repo.full_name)) {
      return
    }

    const owner = repo.full_name.split('/')[0]
    const name = repo.full_name.split('/')[1]

    const { data: info } = await context.octokit.rest.repos.get({
      owner,
      repo: name
    })

    if (!info || String(info.id) !== String(repo.id) || isRepositoryDenied(info.full_name)) {
      return
    }

    if (info.private) return markExistingPrivate(db.Package, info)
    const _package = await db.Package.findOne({
      where: { github_id: repo.id }
    })
    if (_package) {
      await savePublicMetadata(_package, info, context.octokit)
    }
  }

  app.on(['star', 'repository'], async (context) => {
    const payload = context.payload

    if (!payload) {
      return
    }

    if (!payload.repository) {
      return
    }

    if (payload.repository.private) return markExistingPrivate(db.Package, payload.repository)
    const repo = payload.repository

    await updateRepoInfo(context, repo)
  })
}
