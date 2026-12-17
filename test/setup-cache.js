const fs = require('fs')
const os = require('os')
const path = require('path')

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'spr-json-test-'))
process.env.JSON_CACHE_DIR = directory
afterAll(() => fs.promises.rm(directory, { recursive: true, force: true }))
