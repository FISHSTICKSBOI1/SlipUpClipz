'use strict'

// Trusted adapters register object identity at construction. Provider kind strings
// alone cannot confer access to isolated hosted lifecycle operations.
const lifecycle = new WeakSet()
const hosted = new WeakMap()
const step6 = new WeakMap()
const evidence = new WeakMap()
const step6Kind = 'synthetic-step6'
const step6Protocol = 'slipup-cloud-step6-v1'
const unavailable = new WeakSet()

module.exports = {
  registerIsolatedLifecycle: provider => lifecycle.add(provider),
  isIsolatedLifecycle: provider => lifecycle.has(provider),
  registerHostedProvider: (provider, policy) => hosted.set(provider, policy),
  isIsolatedHostedProvider: provider => hosted.has(provider),
  syntheticPolicyFor: provider => hosted.get(provider),
  registerStep6: (provider, control) => step6.set(provider, control),
  step6For: provider => step6.get(provider),
  registerStep6Evidence: (ack, provider) => evidence.set(ack, provider),
  isVerifiedStep6: ack => evidence.has(ack),
  step6EvidenceProvider: ack => evidence.get(ack),
  step6Kind, step6Protocol,
  createUnavailableProvider(generate) {
    const provider = Object.freeze({ generate })
    unavailable.add(provider)
    return provider
  },
  isUnavailableProvider: provider => unavailable.has(provider),
}
