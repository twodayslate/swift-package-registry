const Docker = require('dockerode')

const swiftImage = 'swift:latest'

async function loadSwiftToolchain (docker = new Docker(), image = swiftImage) {
  const pull = await docker.pull(image, { platform: 'linux/amd64' })
  await new Promise((resolve, reject) => {
    docker.modem.followProgress(pull, err => err ? reject(err) : resolve())
  })
  const info = await docker.getImage(image).inspect({ platform: 'linux/amd64' })
  // Official Swift images identify the installed release in SWIFT_VERSION.
  const release = (info.Config?.Env || []).find(value => value.startsWith('SWIFT_VERSION='))
  const version = /^SWIFT_VERSION=(?:swift-)?([0-9]+\.[0-9]+(?:\.[0-9]+)?)(?:-|$)/.exec(release || '')?.[1]
  if (!version) throw new Error('Cannot determine the Swift toolchain version for ' + image)
  // Pin processing to this image even if another pull updates the latest tag.
  return { image: info.Id, version }
}

module.exports = { swiftImage, loadSwiftToolchain }
