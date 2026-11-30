'use strict'

// Trusted adapters register object identity at construction. Provider kind strings
// alone cannot confer access to isolated hosted lifecycle operations.
const lifecycle = new WeakSet()
const hosted = new WeakMap()

module.exports = {
  registerIsolatedLifecycle: provider => lifecycle.add(provider),
  isIsolatedLifecycle: provider => lifecycle.has(provider),
  registerHostedProvider: (provider, policy) => hosted.set(provider, policy),
  isIsolatedHostedProvider: provider => hosted.has(provider),
  syntheticPolicyFor: provider => hosted.get(provider),
}
