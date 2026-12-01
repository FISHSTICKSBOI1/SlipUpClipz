'use strict'

const { requirePython } = require('../../tools/python-preflight.cjs')
const { randomBytes, randomUUID } = require('node:crypto')

const python = process.platform === 'win32' ? requirePython() : null
const launcherCredentials = () => ({python, launcherId: randomUUID(), evidenceKey: randomBytes(32)})

module.exports = { python, launcherCredentials }
