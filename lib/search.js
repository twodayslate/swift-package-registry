const { privateCondition, publicPackageWhere } = require('./package-visibility')
const { parse, tokenize } = require('@muhgholy/search-query-parser')

const CUSTOM_OPERATORS = [
  ...[
    { name: 'before', aliases: ['b4', 'older', 'older_than'] },
    { name: 'after', aliases: ['af', 'newer', 'newer_than'] },
    { name: 'date', aliases: ['d'] }
  ].map(operator => ({ ...operator, type: 'date', allowNegation: true })),
  {
    name: 'label',
    aliases: ['tag', 'l'],
    type: 'string',
    allowNegation: true
  },
  {
    name: 'error',
    aliases: ['errors'],
    type: 'string',
    allowNegation: true
  },
  {
    name: 'processing',
    aliases: ['indexed', 'indexing'],
    type: 'string',
    allowNegation: true
  },
  {
    name: 'stars',
    aliases: ['star', 'stargazers'],
    type: 'size',
    allowNegation: true
  }
]

const MOD_OPERATORS = [...CUSTOM_OPERATORS, {
  name: 'private',
  aliases: [],
  type: 'string',
  allowNegation: true
}]

class InvalidSearchError extends Error {}

function validateModeratorSyntax (query) {
  // The parser tolerates incomplete syntax and can discard a group's negation.
  // Check quotes separately because its tokenizer also accepts unclosed quotes.
  let quote = null
  for (let index = 0; index < query.length; index++) {
    const char = query[index]
    if (quote) {
      if (char === '\\') index++
      else if (char === quote) quote = null
    } else if (char === '"' || char === "'") {
      quote = char
    }
  }
  if (quote) throw new InvalidSearchError('Close each quoted phrase in the search query.')

  let depth = 0
  let needsTerm = true
  for (const token of tokenize(query)) {
    if (token.type === 'LPAREN') {
      depth++
      needsTerm = true
    } else if (token.type === 'RPAREN') {
      if (!depth || needsTerm) throw new InvalidSearchError('Check the parentheses and OR operators in the search query.')
      depth--
      needsTerm = false
    } else if (token.type === 'OR') {
      if (needsTerm) throw new InvalidSearchError('Each OR needs a search term on both sides.')
      needsTerm = true
    } else {
      if ((token.type === 'QUOTED' || token.type === 'NEGATED') && !token.value.trim()) {
        throw new InvalidSearchError('Quoted search terms cannot be empty.')
      }
      needsTerm = false
    }
  }
  if (depth || needsTerm) throw new InvalidSearchError('Check the parentheses and OR operators in the search query.')
}

function validDate (date) {
  return date instanceof Date && Number.isFinite(date.getTime())
}

function validateModeratorFilters (terms) {
  for (const term of terms) {
    if (term.terms) validateModeratorFilters(term.terms)
    const value = String(term.value).toLowerCase()
    if (term.type === 'text' && value.endsWith(':')) {
      const name = value.slice(0, -1)
      const operator = MOD_OPERATORS.find(op => op.name === name || op.aliases.includes(name))
      if (operator) throw new InvalidSearchError('Provide a value for ' + operator.name + ': in the search query.')
    }
    if (term.type === 'private' && !['true', 'yes', '1', 'false', 'no', '0'].includes(value)) {
      throw new InvalidSearchError('Use private:true or private:false to filter by repository visibility.')
    }
    if (term.type === 'processing' && !['true', 'yes', '1', 'false', 'no', '0', 'none', 'any'].includes(value)) {
      throw new InvalidSearchError('Use processing:true, processing:false or processing:any.')
    }
    if (term.type === 'stars' && (!term.size || !Number.isSafeInteger(term.size.bytes) || term.size.bytes < 0)) {
      throw new InvalidSearchError('Use a valid star count, for example stars:>500.')
    }
    if (term.type === 'label' && !value.trim()) {
      throw new InvalidSearchError('Provide a topic, for example topic:swiftui.')
    }
    if (['before', 'after', 'date'].includes(term.type)) {
      const range = term.dateRange
      if (!validDate(term.date) && !(range && validDate(range.start) && validDate(range.end) && range.start <= range.end)) {
        throw new InvalidSearchError('Provide a valid date or an ordered date range, for example after:2024-01-01.')
      }
    }
  }
}

function normalizeSearchTerm (term) {
  if (Array.isArray(term)) {
    return term.join(' ')
  }
  if (typeof term === 'string') {
    return term
  }
  return ''
}

function toArray (value) {
  if (!value) {
    return []
  }
  return Array.isArray(value) ? value : [value]
}

function buildTextCondition (sequelize, Op, value) {
  const wildcard = '%' + value + '%'
  // NOT (false OR NULL) is NULL, which drops failed packages with no manifest.
  const fields = ['info.full_name', 'info.description', 'description.name']
  return {
    [Op.or]: fields.map(field => sequelize.where(
      sequelize.fn('COALESCE', sequelize.json(field), ''),
      { [Op.iLike]: wildcard }
    ))
  }
}

function wrapNegated (Op, condition, negated) {
  if (!negated) {
    return condition
  }
  return { [Op.not]: condition }
}

function buildTextConditions (sequelize, Op, values, negated) {
  const usableValues = toArray(values).filter(Boolean)
  if (usableValues.length === 0) {
    return null
  }
  const conditions = usableValues.map(function (value) {
    return buildTextCondition(sequelize, Op, value)
  })
  const combined = conditions.length === 1 ? conditions[0] : { [Op.or]: conditions }
  return wrapNegated(Op, combined, negated)
}

// Make missing values a non-match before applying NOT, including negated groups.
function buildTopicConditions (Op, values, negated) {
  const usableValues = toArray(values).filter(Boolean)
  if (usableValues.length === 0) {
    return null
  }
  const conditions = usableValues.map(function (value) {
    return { topics: { [Op.ne]: null, [Op.contains]: [value] } }
  })
  const combined = conditions.length === 1 ? conditions[0] : { [Op.or]: conditions }
  return wrapNegated(Op, combined, negated)
}

function buildErrorCondition (Op, term) {
  if (!term) {
    return null
  }

  const rawValue = term.value == null ? '' : String(term.value)
  const value = rawValue.trim().toLowerCase()
  let condition = null

  if (value === '' || value === 'none' || value === 'false' || value === 'no' || value === '0' || value === 'null' || value === 'empty') {
    condition = {
      [Op.or]: [
        { error: null },
        { error: '' }
      ]
    }
  } else if (value === 'any' || value === 'true' || value === 'yes' || value === '1' || value === 'present' || value === 'exists') {
    condition = {
      [Op.and]: [
        { error: { [Op.ne]: null } },
        { error: { [Op.ne]: '' } }
      ]
    }
  } else {
    condition = { error: { [Op.ne]: null, [Op.iLike]: '%' + rawValue.replace(/[\\%_]/g, '\\$&') + '%' } }
  }

  return wrapNegated(Op, condition, term.negated)
}

function buildProcessingCondition (Op, term) {
  if (!term) {
    return null
  }

  const rawValue = term.value == null ? '' : String(term.value)
  const value = rawValue.trim().toLowerCase()
  let condition = null

  if (value === '' || value === 'false' || value === 'no' || value === '0' || value === 'none') {
    condition = {
      [Op.or]: [
        { processing: false },
        { processing: null }
      ]
    }
  } else if (value === 'true' || value === 'yes' || value === '1') {
    condition = { processing: { [Op.ne]: null, [Op.eq]: true } }
  } else if (value === 'any') {
    // Keep a true predicate for OR and NOT, including unknown processing states.
    condition = { [Op.or]: [{ processing: { [Op.ne]: null } }, { processing: null }] }
  } else {
    condition = { processing: { [Op.ne]: null } }
  }

  return wrapNegated(Op, condition, term.negated)
}

function buildDateCondition (sequelize, Op, term) {
  if (!term) {
    return null
  }

  const pushedAt = sequelize.cast(sequelize.json('info.pushed_at'), 'timestamptz')
  let comparison = null

  if (term.dateRange && term.dateRange.start && term.dateRange.end) {
    comparison = { [Op.between]: [term.dateRange.start, term.dateRange.end] }
  } else if (term.date) {
    if (term.type === 'before') {
      comparison = { [Op.lte]: term.date }
    } else if (term.type === 'after') {
      comparison = { [Op.gte]: term.date }
    } else {
      comparison = { [Op.eq]: term.date }
    }
  }

  if (!comparison) {
    return null
  }

  return wrapNegated(Op, [sequelize.where(pushedAt, { [Op.ne]: null, ...comparison })], term.negated)
}

function buildStarsCondition (sequelize, Op, term) {
  if (!term || !term.size || typeof term.size.bytes !== 'number') {
    return null
  }

  const opMap = { gt: Op.gt, lt: Op.lt, eq: Op.eq }
  const comparison = { [opMap[term.size.op]]: term.size.bytes }
  const stars = sequelize.cast(sequelize.json('info.stargazers_count'), 'int')

  return wrapNegated(Op, [sequelize.where(stars, { [Op.ne]: null, ...comparison })], term.negated)
}

function buildTermsConditions (sequelize, Op, terms) {
  const andConditions = []
  if (!Array.isArray(terms)) {
    return andConditions
  }
  terms.forEach(function (term) {
    const condition = buildTermCondition(sequelize, Op, term)
    if (condition) {
      andConditions.push(condition)
    }
  })
  return andConditions
}

function buildTermCondition (sequelize, Op, term) {
  if (!term) {
    return null
  }

  if (term.type === 'or') {
    const orConditions = buildTermsConditions(sequelize, Op, term.terms)
    if (orConditions.length === 0) {
      return null
    }
    return wrapNegated(Op, { [Op.or]: orConditions }, term.negated)
  }

  if (term.type === 'group') {
    const groupConditions = buildTermsConditions(sequelize, Op, term.terms)
    if (groupConditions.length === 0) {
      return null
    }
    const combined = groupConditions.length === 1 ? groupConditions[0] : { [Op.and]: groupConditions }
    return wrapNegated(Op, combined, term.negated)
  }

  if (term.type === 'text' || term.type === 'phrase') {
    return buildTextConditions(sequelize, Op, term.value, term.negated)
  }

  if (term.type === 'label' || term.type === 'tag') {
    return buildTopicConditions(Op, term.value, term.negated)
  }

  if (term.type === 'after' || term.type === 'before' || term.type === 'date') {
    return buildDateCondition(sequelize, Op, term)
  }

  if (term.type === 'stars') {
    return buildStarsCondition(sequelize, Op, term)
  }

  if (term.type === 'error') {
    return buildErrorCondition(Op, term)
  }

  if (term.type === 'private') {
    const isPrivate = ['true', 'yes', '1'].includes(String(term.value).toLowerCase())
    return [privateCondition(term.negated ? !isPrivate : isPrivate)]
  }

  if (term.type === 'processing') {
    return buildProcessingCondition(Op, term)
  }

  if (term.value) {
    return buildTextConditions(sequelize, Op, term.value, term.negated)
  }

  return null
}

function buildTopicFilters (Op, topicQuery) {
  if (Array.isArray(topicQuery)) {
    return topicQuery.filter(Boolean).map(function (topic) {
      return { topics: { [Op.contains]: [topic] } }
    })
  }
  if (typeof topicQuery === 'string' && topicQuery !== '') {
    return { topics: { [Op.contains]: [topicQuery] } }
  }
  return null
}

function hasTermType (terms, targetType) {
  if (!Array.isArray(terms)) {
    return false
  }
  return terms.some(function (term) {
    if (!term) {
      return false
    }
    if (term.type === targetType) {
      return true
    }
    if ((term.type === 'or' || term.type === 'group') && Array.isArray(term.terms)) {
      return hasTermType(term.terms, targetType)
    }
    return false
  })
}

function searchWhere ({ sequelize, Sequelize }, term, { topic, moderator = false } = {}) {
  const Op = Sequelize.Op
  const normalizedTerm = term.replace(/\btopic:/gi, 'label:')
  let terms = []

  if (normalizedTerm.trim() !== '') {
    if (moderator) validateModeratorSyntax(normalizedTerm)
    try {
      terms = parse(normalizedTerm, { operators: moderator ? MOD_OPERATORS : CUSTOM_OPERATORS })
    } catch (error) {
      if (moderator) throw new InvalidSearchError('Could not parse the search query. Check the filter syntax.')
      console.error('Failed to parse search query', error)
      terms = [{ type: 'text', value: normalizedTerm, negated: false }]
    }
  }

  if (moderator) validateModeratorFilters(terms)
  const andStatement = []
  const termConditions = buildTermsConditions(sequelize, Op, terms)
  if (termConditions.length > 0) {
    andStatement.push.apply(andStatement, termConditions)
  }

  if (!moderator && !hasTermType(terms, 'error')) {
    andStatement.push(buildErrorCondition(Op, { value: 'none' }))
  }

  if (!moderator && !hasTermType(terms, 'processing')) {
    andStatement.push({
      [Op.or]: [
        { processing: false },
        { processing: null }
      ]
    })
  }

  const topicFilters = buildTopicFilters(Op, topic)
  if (Array.isArray(topicFilters)) {
    andStatement.push.apply(andStatement, topicFilters)
  } else if (topicFilters) {
    andStatement.push(topicFilters)
  }

  if (!moderator) andStatement.push(publicPackageWhere())
  const where = {}

  if (andStatement.length > 0) {
    where[Op.and] = andStatement
  }
  return where
}

function searchPage (query) {
  const term = normalizeSearchTerm(query.term)
  const topics = toArray(query.topic).filter(Boolean)
  const { page = '1', per_page: size = '50' } = query
  const positiveInteger = value => typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
  if (!positiveInteger(size) || Number(size) > 100) {
    throw new InvalidSearchError('per_page must be an integer from 1 to 100.')
  }
  const perPage = Number(size)
  if (!positiveInteger(page) || !Number.isSafeInteger((Number(page) - 1) * perPage)) {
    throw new InvalidSearchError('page must be a positive integer within the supported range.')
  }
  const number = Number(page)
  function url (path, target = number) {
    const params = new URLSearchParams()
    if (term) params.set('term', term)
    for (const topic of topics) params.append('topic', topic)
    params.set('page', target)
    params.set('per_page', perPage)
    return path + '?' + params
  }
  return { term, topics, number, perPage, url }
}

async function searchPackages (db, { term, topics, number, perPage }, { summary = false } = {}) {
  // A single lookahead row distinguishes a full last page from a page with
  // more results, without an extra count over the entire filtered dataset.
  const packages = await db.Package.findAll({
    where: searchWhere(db, term, { topic: topics }),
    order: [
      [db.sequelize.cast(db.sequelize.json('info.stargazers_count'), 'int'), 'DESC'],
      [db.sequelize.json('info.name'), 'DESC'],
      ['id', 'ASC']
    ],
    ...(summary ? { attributes: ['info', 'description', 'error'] } : {}),
    offset: (number - 1) * perPage,
    limit: perPage + 1,
    raw: true
  })
  return { packages: packages.slice(0, perPage), hasNext: packages.length > perPage }
}

module.exports = function (router) {
  router.get('/search', async function (req, res, next) {
    try {
      const page = searchPage(req.query)
      const { term } = page
      const { packages, hasNext } = await searchPackages(router.db, page, { summary: true })
      const title = term ? term + ' Search' : 'Search'
      res.render('search', { packages, term, title, page, hasNext })
    } catch (error) {
      if (error instanceof InvalidSearchError) return res.status(400).type('text').send(error.message)
      next(error)
    }
  })
}

module.exports.searchWhere = searchWhere
module.exports.searchPage = searchPage
module.exports.searchPackages = searchPackages
module.exports.InvalidSearchError = InvalidSearchError
