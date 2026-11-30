'use strict'

const path = require('node:path')
const repoRoot = path.resolve(__dirname, '../..')

module.exports = require(require.resolve('pg', { paths: [repoRoot, path.join(repoRoot, 'netlify/lib/cloud-ai')] }))
