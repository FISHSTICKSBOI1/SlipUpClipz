'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { setTimeout: sleep } = require('node:timers/promises')

async function inspectStep6Preview(execute, action) {
  async function waitFor(expression) {
    const script = `(() => {
      const result = (${expression});
      return { result, alert: document.querySelector('[role=alert]')?.textContent };
    })()`
    const until = performance.now() + 30_000
    do {
      const { result, alert } = await execute(script)
      if (result) return result
      if (alert) throw Error(alert)
      await sleep(50)
    } while (performance.now() < until)
    throw Error('Timed out waiting for Step 6 panel: ' + expression)
  }

  const button = label => `[...document.querySelectorAll('button')].find(b => b.textContent === ${JSON.stringify(label)})`
  const content = label => `document.body.textContent.includes(${JSON.stringify(label)})`
  if (action === 'retry') {
    await waitFor(`!!(${button('Check unconfirmed submission')})`)
    await execute(`(${button('Check unconfirmed submission')}).click()`)
  }
  await waitFor(content('The GPU is started by the operator.'))
  assert.equal(await execute(`!!(${button('Start shared worker')})`), false)
  if (!['resume', 'retry'].includes(action)) {
    assert.equal(await execute('window.cloudAi.requestCapacity().then(r => r.value?.phase)'), 'downloading')
    await waitFor(content('Downloading the worker image'))
    await waitFor("!!document.querySelector('input[type=checkbox]')")
    await execute("document.querySelector('input[type=checkbox]').click()")
    await waitFor(`(${button('Simulate generation')})?.disabled === false`)
    await execute(`(${button('Simulate generation')}).click()`)
  }

  if (['queue', 'resume', 'retry', 'cancel'].includes(action)) {
    await waitFor(content('Queued in simulation'))
    if (action === 'queue') {
      console.log('STEP6_QUEUE_CONFIRMED')
      return
    }
    if (action === 'cancel') {
      await execute(`(${button('Stop preview')}).click()`)
      await waitFor(content('Preview stopped'))
      return
    }
    console.log('STEP6_RECOVERY_CONFIRMED')
  }
  if (action === 'failure') {
    await waitFor(content('Queued in simulation'))
    console.log('STEP6_QUEUE_CONFIRMED')
    await waitFor(content('The preview could not finish'))
    return
  }

  await waitFor("!!document.querySelector('audio')")
  const bytes = await execute(`(async () => {
    const audio = document.querySelector('audio');
    await audio.play();
    audio.pause();
    return Array.from(new Uint8Array(await (await fetch(audio.src)).arrayBuffer()));
  })()`)
  console.log('STEP6_PREVIEW_SHA ' + createHash('sha256').update(Buffer.from(bytes)).digest('hex'))
}

module.exports = { inspectStep6Preview }
