'use strict'

const { parseArgs } = require('node:util')
const { mintToken } = require('./bearer.cjs')
const { integer } = require('./config.cjs')

try {
  const { values } = parseArgs({ options: {
    key: { type: 'string' }, subject: { type: 'string' }, 'ttl-seconds': { type: 'string', default: '900' },
  } })
  if (!values.key) throw new Error('local_key_required')
  process.stdout.write(mintToken(values.key, { subject: values.subject, ttl: integer(values['ttl-seconds'], 1, 900) }) + '\n')
} catch {
  process.stderr.write('Usage: node mint-token.cjs --key <printed tokenKeyPath> [--subject <dev subject>] [--ttl-seconds 900]\n')
  process.exitCode = 1
}
