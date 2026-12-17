'use strict'

module.exports = (sequelize, DataTypes, options = {}) => sequelize.define('JsonCacheGeneration', {
  id: { type: DataTypes.INTEGER, primaryKey: true },
  value: { type: DataTypes.UUID, allowNull: false }
}, { timestamps: false, ...options })
