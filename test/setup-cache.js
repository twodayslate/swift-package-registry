const fs = require('fs')
const os = require('os')
const path = require('path')

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'spr-json-test-'))
process.env.JSON_CACHE_DIR = directory
// An export can rename its temporary file after the response ends, leaving
// the directory nonempty between the cleanup scan and rmdir.
afterAll(() => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3 }))
