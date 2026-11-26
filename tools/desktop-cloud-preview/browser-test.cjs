const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { resolve } = require('node:path')
const http = require('node:http')
const { chromium } = require(process.argv[2] ? resolve(process.argv[2]) : 'playwright')

const origin = 'http://127.0.0.1:5178'
const browserOrigin = 'https://desktop-preview.invalid'
const url = `${browserOrigin}/tools/desktop-cloud-preview/`

function localRequest(path, method = 'GET', consent = false) {
  return new Promise((resolve, reject) => {
    const req = http.request(origin + path, {
      method, agent: false, headers: {
        'Sec-Fetch-Site': 'same-origin',
        ...(consent && { 'X-SlipUpClipz-Preview-Consent': 'synthetic-reference' }),
      },
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => resolve({
        status: response.statusCode,
        contentType: response.headers['content-type'] ?? 'application/octet-stream',
        body: Buffer.concat(chunks),
      }))
    })
    req.setTimeout(10_000, () => req.destroy(new Error(`Local request timed out: ${path}`)))
    req.on('error', reject)
    req.end()
  })
}

async function test() {
  const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--config', 'tools/desktop-cloud-preview/vite.config.mjs'],
    { stdio: ['ignore', 'pipe', 'inherit'] })
  try {
    await new Promise((ready, fail) => {
      const timer = setTimeout(() => fail(new Error('Local preview did not start')), 15_000)
      server.once('exit', code => { clearTimeout(timer); fail(new Error(`Preview exited: ${code}`)) })
      server.stdout.on('data', data => {
        if (String(data).includes(origin)) { clearTimeout(timer); ready() }
      })
    })
    const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--no-proxy-server'] })
    try {
      const page = await browser.newPage({ viewport: { width: 880, height: 800 } })
      page.setDefaultTimeout(15_000)
      const pageErrors = []
      page.on('pageerror', error => { pageErrors.push(error.message); console.error(error.message) })
      page.on('console', message => { if (message.type() === 'error') console.error(message.text()) })
      await page.routeWebSocket('**/*', socket => socket.close())
      const sample = require('node:fs').readFileSync('tools/gpu-smoke/reference.espeak-ng.wav').toString('base64')
      await page.addInitScript(sample => {
        const original = window.fetch.bind(window)
        let balance = 10
        let state = 'queued'
        let submitted = 0
        let capacityPolls = 0
        window.fetch = async (input, options) => {
          if (typeof input !== 'string' || !input.startsWith('/__desktop-cloud-preview/')) return original(input, options)
          if (input.endsWith('/balance')) return Response.json({ available: balance })
          if (input.endsWith('/capacity')) {
            if (options?.method === 'POST') return Response.json({ phase: 'allocating' })
            return Response.json(++capacityPolls < 4 ? { phase: 'downloading', downloadPercent: 50 } : { phase: 'ready' })
          }
          if (options?.method === 'POST') {
            if (options.headers?.['X-SlipUpClipz-Preview-Consent'] !== 'synthetic-reference') {
              return Response.json({ error: 'cloud_consent_required' }, { status: 403 })
            }
            balance -= 1
            state = 'queued'
            submitted += 1
            return Response.json({ id: 'job-' + submitted })
          }
          if (options?.method === 'DELETE') {
            if (state === 'queued') balance += 1
            state = 'cancelled'
            return Response.json({ status: state })
          }
          if (input.endsWith('/audio')) return new Response(Uint8Array.from(atob(sample), byte => byte.charCodeAt(0)), { headers: { 'Content-Type': 'audio/wav' } })
          if (submitted > 1) state = 'succeeded'
          return Response.json({ status: state })
        }
      }, sample)
      const ready = await localRequest(new URL(url).pathname)
      assert.equal(ready.status, 200)
      await page.route('**/*', async route => {
        const request = route.request()
        const address = new URL(request.url())
        if (address.origin !== browserOrigin) return route.abort()
        if (request.resourceType() === 'document' && address.pathname === new URL(url).pathname) {
          return route.fulfill(ready)
        }
        // Send only localhost requests through the test process. This also works
        // when the browser process cannot reach the development server directly.
        try {
          await route.fulfill(await localRequest(address.pathname + address.search, request.method()))
        } catch (error) {
          pageErrors.push(`${new URL(request.url()).pathname}: ${error.message}`)
          console.error(pageErrors.at(-1))
          await route.abort()
        }
      })
      const balance = await localRequest('/__desktop-cloud-preview/cloud-ai/balance')
      assert.equal(balance.status, 200)
      assert.equal(JSON.parse(balance.body).available, 10)
      assert.equal((await localRequest('/__desktop-cloud-preview/cloud-ai/jobs', 'POST')).status, 403)
      const capacityPath = '/__desktop-cloud-preview/cloud-ai/capacity'
      assert.equal(JSON.parse((await localRequest(capacityPath)).body).phase, 'stopped')
      assert.equal((await localRequest(capacityPath, 'POST')).status, 200)
      let capacity
      for (let attempt = 0; attempt < 20; attempt++) {
        capacity = JSON.parse((await localRequest(capacityPath)).body).phase
        if (capacity === 'ready') break
        await new Promise(resolve => setTimeout(resolve, 250))
      }
      assert.equal(capacity, 'ready')
      const created = await localRequest('/__desktop-cloud-preview/cloud-ai/jobs', 'POST', true)
      assert.equal(created.status, 200)
      const jobPath = '/__desktop-cloud-preview/cloud-ai/jobs/' + JSON.parse(created.body).id
      const cancelled = await localRequest(jobPath, 'DELETE')
      assert.equal(JSON.parse(cancelled.body).status, 'cancelled')
      const other = await localRequest('/__desktop-cloud-preview/cloud-ai/jobs', 'POST', true)
      const otherJob = '/__desktop-cloud-preview/cloud-ai/jobs/' + JSON.parse(other.body).id
      let state
      for (let attempt = 0; attempt < 20; attempt += 1) {
        state = JSON.parse((await localRequest(otherJob)).body).status
        if (state === 'succeeded') break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      assert.equal(state, 'succeeded')
      const audio = await localRequest(otherJob + '/audio')
      assert.equal(audio.contentType, 'audio/wav')
      assert.equal(audio.body.toString('base64'), sample)
      await page.goto(url, { waitUntil: 'commit', timeout: 20_000 })
      const local = page.getByRole('radio', { name: /Local AI/ })
      const cloud = page.getByRole('radio', { name: /Cloud AI/ })
      assert.equal(await local.isChecked(), true)
      await page.getByRole('checkbox').check()
      await page.getByText('Transcript ready', { exact: true }).waitFor()
      const transcript = page.getByLabel('Exact words in the clip')
      const original = await transcript.inputValue()
      const target = page.getByLabel('What should the AI say?')
      await target.fill('Keep this draft.')
      await page.getByRole('button', { name: 'Generate AI voice', exact: true }).click()
      await page.getByRole('button', { name: 'Save AI clip to library' }).waitFor()
      await cloud.check()
      assert.equal(await target.isVisible(), false)
      assert.equal(await page.getByRole('button', { name: 'Simulate generation', exact: true }).isDisabled(), true)
      await page.getByRole('button', { name: 'Start shared worker' }).click()
      await page.getByText('Downloading the worker image… 50%').waitFor()
      assert.equal(await page.locator('dd').first().innerText(), '10')
      await local.check()
      assert.equal(await target.inputValue(), 'Keep this draft.')
      await cloud.check()
      await page.getByText('The shared worker is ready.').waitFor()
      await page.getByRole('checkbox', { name: /process the synthetic reference/ }).check()
      await page.getByRole('button', { name: 'Simulate generation', exact: true }).click()
      await page.getByRole('button', { name: 'Stop preview' }).click()
      await page.getByText('Preview stopped', { exact: true }).first().waitFor()
      assert.equal(await page.locator('dd').first().innerText(), '10')
      await page.getByRole('button', { name: 'Simulate generation', exact: true }).click()
      await page.getByLabel('Synthetic sample 1', { exact: true }).waitFor()
      await page.waitForFunction(() => document.querySelector('dd')?.textContent === '9')
      await local.check()
      assert.equal(await transcript.inputValue(), original)
      assert.equal(await target.inputValue(), 'Keep this draft.')
      assert.equal(await page.getByRole('checkbox').isChecked(), true)
      await target.fill('An edited draft.')
      await page.getByRole('button', { name: 'Generate Again' }).click()
      await page.getByRole('button', { name: 'Play Generated voice 2' }).waitFor()
      await page.getByRole('button', { name: 'Save AI clip to library' }).first().click()
      await page.getByRole('button', { name: 'Saved to library' }).waitFor()
      await cloud.check()
      await page.getByLabel('Synthetic sample 1', { exact: true }).waitFor()
      if (process.env.DESKTOP_PREVIEW_SCREENSHOT) {
        await page.getByRole('dialog').screenshot({ path: process.env.DESKTOP_PREVIEW_SCREENSHOT })
      }
      await page.goto(`${url}?local-only`)
      await page.getByRole('button', { name: 'Generate AI voice', exact: true }).waitFor()
      assert.equal(await page.getByRole('radio', { name: /Cloud AI/ }).count(), 0)
      assert.deepEqual(pageErrors, [])
      console.log('Desktop dialog passed: shared startup, editing during startup, draft preservation, variations, save, simulated cancellation and credits, and Local-only view.')
    } catch (error) {
      for (const page of browser.contexts().flatMap(context => context.pages())) {
        console.error((await page.locator('body').innerText({ timeout: 1000 }).catch(() => '')).slice(0, 600))
      }
      throw error
    } finally { await browser.close() }
  } finally { server.kill() }
}

test().catch(error => { console.error(error); process.exitCode = 1 })
