jest.mock('dockerode', () => jest.fn())
const Docker = require('dockerode')
const { loadSwiftToolchain } = require('../lib/swift-toolchain')

let docker
let inspect

beforeEach(() => {
  inspect = jest.fn().mockResolvedValue({
    Id: 'sha256:swift644',
    Config: { Env: ['PATH=/usr/bin', 'SWIFT_VERSION=swift-6.4.4-RELEASE'] }
  })
  docker = {
    pull: jest.fn().mockResolvedValue('progress'),
    modem: { followProgress: jest.fn((stream, callback) => callback()) },
    getImage: jest.fn(() => ({ inspect }))
  }
  Docker.mockImplementation(() => docker)
})

test('reads the installed Swift release and pins the image used for processing', async () => {
  expect(await loadSwiftToolchain()).toEqual({ image: 'sha256:swift644', version: '6.4.4' })
  expect(docker.pull).toHaveBeenCalledWith('swift:latest', { platform: 'linux/amd64' })
  expect(docker.getImage).toHaveBeenCalledWith('swift:latest')
  expect(inspect).toHaveBeenCalledWith({ platform: 'linux/amd64' })
})

test('waits for the image download before reading the toolchain', async () => {
  let finish
  docker.modem.followProgress.mockImplementation((stream, callback) => { finish = callback })
  const loading = loadSwiftToolchain(docker)
  await new Promise(resolve => setImmediate(resolve))
  expect(inspect).not.toHaveBeenCalled()
  finish()
  await loading
  expect(inspect).toHaveBeenCalledTimes(1)
})

test('image download failures propagate without inspecting a stale image', async () => {
  docker.modem.followProgress.mockImplementation((stream, callback) => callback(new Error('Image download failed')))
  await expect(loadSwiftToolchain(docker)).rejects.toThrow('Image download failed')
  expect(inspect).not.toHaveBeenCalled()
})

test('missing toolchain metadata fails instead of guessing a Swift version', async () => {
  inspect.mockResolvedValue({ Config: { Env: [] } })
  await expect(loadSwiftToolchain(docker)).rejects.toThrow('Cannot determine the Swift toolchain version')
})
