import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { STORE_LOCAL_AI_MESSAGE, WEBSITE_AI_MISSING_MESSAGE } from './storeEdition.ts'
import { customerInstallError } from '../electron/aiComponent.ts'

describe('Store edition AI copy', () => {
  it('points Store customers to the website edition and does not offer a download', () => {
    assert.match(STORE_LOCAL_AI_MESSAGE, /website edition/)
    assert.match(STORE_LOCAL_AI_MESSAGE, /does not include it/)
    assert.match(STORE_LOCAL_AI_MESSAGE, /does not download/)
    assert.equal(/install the voice engine/i.test(STORE_LOCAL_AI_MESSAGE), false)
    assert.equal(customerInstallError(STORE_LOCAL_AI_MESSAGE), STORE_LOCAL_AI_MESSAGE)
  })

  it('keeps the website missing-engine message on the website install path', () => {
    assert.match(WEBSITE_AI_MISSING_MESSAGE, /Install the voice engine from Settings/)
    assert.equal(/Microsoft Store package that includes/i.test(WEBSITE_AI_MISSING_MESSAGE), false)
  })
})
