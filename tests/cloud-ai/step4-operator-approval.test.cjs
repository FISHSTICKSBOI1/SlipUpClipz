'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { requireOperator } = require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')

const group = 'slipupclipz-cloud-desktop-synthetic-step4-test'
const binding = { instanceId: '00000000-0000-4000-8000-000000000001',
  machineId: 'rehearsal-machine-01', leaseId: '00000000-0000-4000-8000-000000000002' }
const keySha256 = '0123456789abcdef'.repeat(4)
const approvalDeadline = new Date(2026, 0, 1, 12, 34, 56).getTime()

test('the approval console prints the structured line and copyable fields before a single prompt', async () => {
  const lines = []
  const { signal } = new AbortController()
  await requireOperator({ binding, group, keySha256, approvalDeadline, approvalBudget: 120_000, signal,
    output: line => lines.push(line),
    async prompt(message, options) {
      assert.equal(options.signal, signal)
      lines.push(message)
      return keySha256.slice(0, 16)
    },
  })
  assert.deepEqual(lines, [
    `ENROLLMENT_APPROVAL group=${group} instance_id=${binding.instanceId} machine_id=${binding.machineId} lease=${binding.leaseId} fingerprint=${keySha256}`,
    `  instance_id: ${binding.instanceId}`,
    `  machine_id:  ${binding.machineId}`,
    `  fingerprint: ${keySha256}`,
    '  approval time available: 120 s (until 12:34:56 local)',
    'Type the first 16 hex characters of the fingerprint: ',
  ])
})

test('an abort ends a pending approval even if the prompt never answers', async () => {
  const controller = new AbortController()
  let prompts = 0
  const approval = requireOperator({ binding, group, keySha256, approvalDeadline, approvalBudget: 25_000,
    signal: controller.signal, output: () => {},
    prompt() {
      prompts++
      return new Promise(() => {})
    },
  })
  controller.abort()
  await assert.rejects(approval, /log_attestation_denied/)
  assert.equal(prompts, 1)
})
