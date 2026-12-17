'use strict'

const { join } = require('node:path')

process.env.SLIPUP_PILOT_CONFIG = join(__dirname, 'pilot-config.fixture.json')
