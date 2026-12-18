var { asyncRunCommand } = require('./docker')
var Docker = require('dockerode')
var docker = new Docker()
const { Octokit } = require('@octokit/rest')
const { refreshReadme } = require('./readme-cache')
const isRepositoryDenied = require('./repository-denylist')
const { skippedError, markPrivate, savePublicMetadata } = require('./package-visibility')
const { getRepository } = require('./repository-cache')
const latestRelease = require('./latest-release')

async function skipPackage (pkg) {
  // Only persist the status. The GitHub response may contain private metadata.
  pkg.processing = false
  pkg.error = skippedError
  await pkg.save({ fields: ['processing', 'error'] })
  return pkg
}

const dockerTags = ['swift:latest']

var robotPackage = async function (_package) {
  const fullName = _package.info ? _package.info.full_name : _package.full_name
  if (_package.info && _package.info.private) return markPrivate(_package)
  if (isRepositoryDenied(fullName)) {
    return skipPackage(_package)
  }

  const personalAccess = new Octokit({
    auth: process.env.GITHUB_PERSONAL_ACCESS_TOKEN
  })

  // Resolve redirects before processing an existing record with a stale name.
  const [owner, repo] = fullName.split('/')
  const repository = await getRepository(personalAccess, owner, repo, _package)
  if (isRepositoryDenied(repository.data.full_name)) {
    return skipPackage(_package)
  }
  // A previous owner/name can now point to a different repository.
  const expectedId = _package.github_id != null ? _package.github_id : _package.info && _package.info.id
  if (expectedId != null && String(expectedId) !== String(repository.data.id)) {
    throw new Error('GitHub repository ID changed for ' + fullName)
  }
  if (repository.data.private) return markPrivate(_package)
  const etag = (repository.headers && repository.headers.etag) || null
  if (!await savePublicMetadata(_package, repository.data, null, etag)) return _package

  try {
    console.log('robotPackage: checking docker daemon')
    await docker.ping()
    console.log('robotPackage: docker daemon reachable')
  } catch (err) {
    console.error('robotPackage: docker daemon not reachable', err)
    throw err
  }

  try {
    console.log('trying for', _package.info.name)
    const release = await latestRelease(personalAccess, _package.info)
    const ref = release ? release.tag_name : _package.info.default_branch

    if (release && release.body) {
      const readmemd = await personalAccess.markdown.render({ text: release.body, mode: 'gfm', context: _package.info.full_name })
      release.body = readmemd.data
    }
    _package.latest_release = release
    await _package.save()

    await refreshReadme(personalAccess, _package, { ref })

    const topics = await personalAccess.repos.getAllTopics({ owner: _package.info.owner.login, repo: _package.info.name })
    _package.topics = topics.data.names
    await _package.save()

    var cb = async function (err, swiftDump, toolsVersion, description, dependencies) {
      if (swiftDump) { _package.dump = swiftDump }
      if (toolsVersion) { _package.tools_version = toolsVersion }
      if (description) { _package.description = description }
      if (dependencies) { _package.dependencies = dependencies }
      _package.processing = false
      if (err) {
        _package.error = err.message || err
      } else {
        _package.error = null
        // Advance the processing validator only after all parsing succeeds.
        _package.processed_etag = etag
        _package.processed_ref = ref
        _package.processed_commit = resultData.commit
        // Another run may have changed the stored source since this instance
        // was loaded. Keep all validators paired with this run's output.
        for (const field of ['processed_etag', 'processed_ref', 'processed_commit']) _package.changed(field, true)
      }

      await _package.save()
      return _package
    }

    var lastErr
    var resultData = {}

    console.log('robotPackage: starting docker processing for', _package.info.full_name)
    for (var index = 0; index < dockerTags.length; index++) {
      try {
        console.log('robotPackage: trying docker tag', dockerTags[index], 'ref', ref)
        resultData = await processSwiftPackage(dockerTags[index], ref, _package.info.git_url.replace('git://', 'https://'))
        return await cb(null, resultData.swiftDump, resultData.toolsVersion, resultData.description, resultData.dependencies)
      } catch (err) {
        console.error('robotPackage: docker tag failed', dockerTags[index], err)
        lastErr = err
      }
    }

    return await cb(lastErr, resultData.swiftDump, resultData.toolsVersion, resultData.description, resultData.dependencies)
  } catch (err) {
    console.log('robotPackage: got an error in robotPackage', err)
    throw err
  }
}

var processSwiftPackage = async function (dockerTag, branch, cloneUrl) {
  console.log('processing swift package', dockerTag, branch, cloneUrl)
  var _container

  var swiftDump
  var toolsVersion
  var description
  var dependencies
  let commit

  const baseDir = '/usr/src/'
  const packageDir = '/usr/src/package'

  async function cleanup (err) {
    if (_container) {
      try {
        await new Promise((resolve) => {
          _container.stop(() => {
            _container.remove(() => {
              resolve()
            })
          })
        })
      } catch (cleanupErr) {
        console.log('Error during cleanup:', cleanupErr)
      }
    }

    if (err) {
      console.log('done with error', err)
      throw err
    } else {
      console.log('done with package processing')
      return { swiftDump, toolsVersion, description, dependencies, commit }
    }
  }

  async function runCommandAndCheck (cmd, dir, acceptAnyways) {
    const { stdout, stderr, data } = await asyncRunCommand(_container, cmd, dir)
    const inspectData = data
    console.log('got stdout, stderr', stdout, stderr, inspectData)

    if (inspectData.ExitCode !== 0) {
      if (inspectData.ProcessConfig.entrypoint === 'timeout' && inspectData.ExitCode === 124) {
        console.log('Got a timeout!', cmd, stdout, stderr, inspectData)
        if (!acceptAnyways) {
          throw new Error((stderr || stdout) + '\nTimeout exceeded')
        }
      }

      console.log('exit code not zero when running', cmd, stdout, stderr, inspectData)
      if (!acceptAnyways) {
        throw new Error(stderr || stdout)
      }
    }
    return { stdout, stderr, data }
  }

  try {
    console.log('processSwiftPackage: pulling docker image', dockerTag)
    const pull = await docker.pull(dockerTag, { platform: 'linux/amd64' })
    // pull() resolves with the progress stream, before the image is available.
    await new Promise((resolve, reject) => {
      docker.modem.followProgress(pull, err => err ? reject(err) : resolve())
    })
    console.log('processSwiftPackage: creating container', dockerTag)
    const container = await docker.createContainer({ Image: dockerTag, Cmd: ['/bin/bash'], AutoRemove: true, Tty: true, platform: 'linux/amd64' })
    await container.start()
    console.log('processSwiftPackage: container started', container.id)
    _container = container
    await runCommandAndCheck(['git', 'clone', cloneUrl, '--recurse-submodules', '--branch', branch, '--single-branch', 'package'], baseDir)
    const revision = await runCommandAndCheck(['git', 'rev-parse', 'HEAD'], packageDir)
    commit = revision.stdout.trim()

    const toolsResult = await runCommandAndCheck(['swift', 'package', 'tools-version'], packageDir)
    toolsVersion = toolsResult.stdout.trim()

    await runCommandAndCheck(['timeout', '--signal=ABRT', '1800', 'swift', 'package', 'resolve'], packageDir, true)

    const describeResult = await runCommandAndCheck(['swift', 'package', 'describe', '--type=json'], packageDir, true)
    try {
      description = JSON.parse(describeResult.stdout)
    } catch (err) {
      // ignore JSON parse errors
    }

    const dependenciesResult = await runCommandAndCheck(['timeout', '--signal=ABRT', '1800', 'swift', 'package', 'show-dependencies', '--format=json'], packageDir)
    dependencies = JSON.parse(dependenciesResult.stdout.substr(dependenciesResult.stdout.indexOf('{')))

    const dumpResult = await runCommandAndCheck(['swift', 'package', 'dump-package'], packageDir)
    swiftDump = JSON.parse(dumpResult.stdout)
  } catch (err) {
    return await cleanup(err)
  }

  return await cleanup(null)
}

async function parsePackage (source, pkg) {
  try {
    return await robotPackage(pkg)
  } catch (err) {
    // GitHub and Docker setup can fail before the Swift parser records a result.
    pkg.processing = false
    pkg.error = err.message || String(err)
    await pkg.save({ fields: ['processing', 'error'] })
    throw err
  }
}

module.exports = {
  parsePackageRequest: parsePackage,
  parsePackageContext: parsePackage,
  parsePackageRobot: parsePackage
}
