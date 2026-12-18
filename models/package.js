'use strict'
const apicache = require('apicache')
const jsonCache = require('../lib/json-cache')

async function clearCache () {
  // The database trigger already advanced the token in the package transaction.
  // Skip local cleanup as well when a bulk statement did not change any rows.
  if (!await jsonCache.refresh()) return
  // Clearing by key also cancels apicache 1.x's expiration timers.
  apicache.getIndex().all.forEach(key => apicache.clear(key))
}

function invalidateCache (options) {
  // A reader can still see old rows until the transaction commits.
  let transaction = options.transaction
  while (transaction && transaction.parent) transaction = transaction.parent
  if (transaction) {
    transaction.afterCommit(clearCache)
  } else {
    return clearCache()
  }
}

module.exports = (sequelize, DataTypes) => {
  const Package = sequelize.define('Package', {
    github_id: DataTypes.BIGINT, // using this so we don't have to search in info

    info: {
      type: DataTypes.JSONB,
      allowNull: false,
      validate: {
        notNull: { msg: 'repository inforamtion is required' }
      }
    },
    repository_etag: DataTypes.STRING,
    processed_etag: DataTypes.STRING,
    processed_ref: DataTypes.TEXT,
    processed_commit: DataTypes.STRING,
    latest_release: DataTypes.JSONB,
    topics: DataTypes.ARRAY(DataTypes.STRING),
    processing: {
      type: DataTypes.BOOLEAN,
      defaultValue: true
    },
    error: DataTypes.TEXT,
    tools_version: DataTypes.STRING,
    description: DataTypes.JSONB, // swift package describe
    dependencies: DataTypes.JSONB, // swift package show-dependencies
    dump: DataTypes.JSONB, // swift package dump-package
    readme: DataTypes.TEXT,
    readme_ref: DataTypes.TEXT,
    readme_etag: DataTypes.STRING,
    readme_version: DataTypes.INTEGER,
    readme_fetched_at: DataTypes.DATE,

    is_installed: { // if the owner has this repository installed
      type: DataTypes.BOOLEAN,
      defaultValue: false
    },

    createdAt: {
      type: DataTypes.DATE,
      defaultValue: sequelize.NOW
      // This way, the current date/time will be used to populate this column (at the moment of insertion)
    },
    updatedAt: {
      type: DataTypes.DATE,
      defaultValue: sequelize.NOW
      // This way, the current date/time will be used to populate this column (at the moment of insertion)
    }
  }, {
    hooks: {
      afterSave: (pkg, options) => invalidateCache(options),
      afterDestroy: (pkg, options) => invalidateCache(options),
      afterBulkCreate: (packages, options) => invalidateCache(options),
      afterBulkUpdate: invalidateCache,
      afterBulkDestroy: invalidateCache
    }
  })
  Package.associate = function (models) {
    // associations can be defined here
  }
  return Package
}
