const { QueryTypes } = require('sequelize')

module.exports = async function duplicatePackages (Package) {
  const sequelize = Package.sequelize
  const table = sequelize.getQueryInterface().queryGenerator.quoteTable(Package.getTableName())
  // Match repository identities, not Swift package names (which may be shared
  // by unrelated repositories). Missing identities must not form a group.
  // Legacy rows can have an ID only in info; keep it as text to preserve BIGINTs.
  const rows = await sequelize.query(`
    WITH identities AS (
      SELECT id, 'github_id' AS kind,
        COALESCE(github_id::text, NULLIF(BTRIM(info->>'id'), '')) AS value
      FROM ${table}
      UNION ALL
      SELECT id, 'full_name', LOWER(BTRIM(info->>'full_name'))
      FROM ${table} WHERE NULLIF(BTRIM(info->>'full_name'), '') IS NOT NULL
    ), duplicates AS (
      SELECT kind, value FROM identities WHERE value IS NOT NULL
      GROUP BY kind, value HAVING COUNT(*) > 1
    )
    SELECT d.kind, d.value, p.id,
      COALESCE(p.github_id::text, NULLIF(BTRIM(p.info->>'id'), '')) AS github_id,
      p.info->>'full_name' AS full_name, p.info->'private' AS private,
      p.processing, p.error, p."createdAt", p."updatedAt"
    FROM duplicates d JOIN identities i USING (kind, value)
    JOIN ${table} p ON p.id = i.id
    ORDER BY d.kind, d.value, p.id
  `, { type: QueryTypes.SELECT })

  const matches = new Map()
  for (const { kind, value, ...pkg } of rows) {
    const key = JSON.stringify([kind, value])
    if (!matches.has(key)) matches.set(key, { kind, value, packages: [] })
    matches.get(key).packages.push(pkg)
  }

  // A pair that shares both its ID and name should only appear once, with
  // both reasons shown. Overlapping groups with different records stay intact.
  const groups = new Map()
  for (const { kind, value, packages } of matches.values()) {
    const key = packages.map(pkg => pkg.id).join(',')
    if (!groups.has(key)) groups.set(key, { matches: [], packages })
    groups.get(key).matches.push({ kind, value })
  }
  return Array.from(groups.values())
}
