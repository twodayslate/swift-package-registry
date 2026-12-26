const { createHash, randomUUID } = require('crypto')

module.exports = function createGenerationStore (Model) {
  return {
    async read ({ deadline } = {}) {
      if (deadline !== undefined) {
        // Publication only needs to verify an existing token. Include time
        // spent waiting for a pooled connection in the validation deadline.
        return Model.sequelize.transaction(async transaction => {
          const remaining = deadline - Date.now()
          if (remaining <= 0) return
          // Keep a shorter server timeout and restrict the change to this
          // transaction so the next borrower inherits the original setting.
          const setTimeoutSql = `
            SELECT set_config('statement_timeout',
              LEAST(NULLIF(setting::integer, 0), $1::integer)::text, true)
            FROM pg_settings WHERE name = 'statement_timeout'`
          await Model.sequelize.query(setTimeoutSql, { bind: [remaining], transaction })
          const row = await Model.findByPk(1, { raw: true, transaction })
          return row?.value
        })
      }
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

module.exports.installPackageInvalidation = async function installPackageInvalidation (db, transaction) {
  const { sequelize, Package, JsonCacheGeneration } = db
  if (!JsonCacheGeneration) return
  if (!transaction) return sequelize.transaction(transaction => installPackageInvalidation(db, transaction))
  const generator = sequelize.getQueryInterface().queryGenerator
  const quote = value => generator.quoteIdentifier(value)
  const execute = sql => sequelize.query(sql, { transaction })
  async function relation (Model) {
    const [rows] = await sequelize.query(`
      SELECT n.nspname AS schema, c.relname AS name
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.oid = to_regclass($1)`, { bind: [generator.quoteTable(Model.getTableName())], transaction })
    if (!rows.length) throw new Error('Missing cache invalidation table: ' + Model.name)
    return rows[0]
  }
  const packages = await relation(Package)
  const generations = await relation(JsonCacheGeneration)
  const packageTable = quote(packages.schema) + '.' + quote(packages.name)
  const generationTable = quote(generations.schema) + '.' + quote(generations.name)
  const suffix = createHash('sha256').update(packageTable).digest('hex').slice(0, 16)
  const invalidate = quote(packages.schema) + '.' + quote('invalidate_json_cache_' + suffix)
  // The token and package changes share the statement's transaction. Transition
  // tables also let an UPDATE or DELETE affecting no rows leave the token alone.
  await execute(`CREATE OR REPLACE FUNCTION ${invalidate}() RETURNS trigger LANGUAGE plpgsql AS $cache$
    BEGIN
      IF TG_OP = 'TRUNCATE' THEN
        IF NOT EXISTS (SELECT 1 FROM ${packageTable}) THEN RETURN NULL; END IF;
      ELSIF NOT EXISTS (SELECT 1 FROM changed_packages) THEN
        RETURN NULL;
      END IF;
      INSERT INTO ${generationTable} (id, value) VALUES (1, gen_random_uuid())
        ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value;
      RETURN NULL;
    END;
    $cache$`)
  for (const [event, rows] of [['INSERT', 'NEW'], ['UPDATE', 'NEW'], ['DELETE', 'OLD'], ['TRUNCATE', null]]) {
    const trigger = quote('invalidate_json_cache_' + event.toLowerCase())
    await execute(`DROP TRIGGER IF EXISTS ${trigger} ON ${packageTable}`)
    const timing = rows ? 'AFTER' : 'BEFORE'
    const transition = rows ? `REFERENCING ${rows} TABLE AS changed_packages` : ''
    await execute(`CREATE TRIGGER ${trigger} ${timing} ${event} ON ${packageTable}
      ${transition} FOR EACH STATEMENT EXECUTE FUNCTION ${invalidate}()`)
  }
}
