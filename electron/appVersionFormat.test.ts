import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { formatDisplayedVersion, publicVersionFromStorePackage } from './appVersionFormat.ts'

describe('formatDisplayedVersion', () => {
  it('shows the packaged version unchanged', () => {
    assert.equal(formatDisplayedVersion('0.1.5', true), '0.1.5')
  })

  it('marks an unpackaged build so it is not shown as a release', () => {
    assert.equal(formatDisplayedVersion('0.1.5', false), '0.1.5-dev')
  })

  it('does not add a second dev suffix', () => {
    assert.equal(formatDisplayedVersion('0.1.5-dev', false), '0.1.5-dev')
  })

  it('shows Store package 1.0.6 as the public version 0.1.6', () => {
    assert.equal(publicVersionFromStorePackage('1.0.6'), '0.1.6')
    assert.equal(publicVersionFromStorePackage('1.0.6.0'), '0.1.6')
    assert.equal(publicVersionFromStorePackage('0.1.6'), '0.1.6')
  })

  it('uses the independent public version when the Store package advances', () => {
    assert.equal(publicVersionFromStorePackage('1.0.6.0', '0.1.6'), '0.1.6')
    assert.equal(publicVersionFromStorePackage('1.0.7.0', '0.1.6'), '0.1.6')
    assert.equal(publicVersionFromStorePackage('1.0.8.0', '0.1.7'), '0.1.7')
    assert.equal(publicVersionFromStorePackage('1.0.6.0', 'invalid'), '0.1.6')
  })
})
