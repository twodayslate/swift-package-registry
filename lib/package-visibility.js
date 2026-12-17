const { Op } = require('sequelize')

const skippedError = 'Skipped private or excluded repository'

// Public endpoints that include failed parses must still omit skipped records.
function publicPackageWhere () {
  return { [Op.or]: [{ error: null }, { error: { [Op.ne]: skippedError } }] }
}

module.exports = { skippedError, publicPackageWhere }
