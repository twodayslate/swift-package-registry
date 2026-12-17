const { randomUUID } = require('crypto')

module.exports = function createGenerationStore (Model) {
  return {
    async read () {
      const row = await Model.findByPk(1, { raw: true })
      if (row) return row.value
      const [created] = await Model.findOrCreate({ where: { id: 1 }, defaults: { value: randomUUID() } })
      return created.value
    },
    async advance () {
      const value = randomUUID()
      await Model.upsert({ id: 1, value })
      return value
    }
  }
}
