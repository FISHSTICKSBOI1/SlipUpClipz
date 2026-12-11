import { mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { expect, test as base } from '@playwright/test'
import { encodeWav } from '../src/tools/audioProcessing'

declare global {
  interface Window {
    toolTestRequests: number
    toolTestStreams: MediaStream[]
  }
}

const origin = 'http://127.0.0.1:4174'
const pages = {
  '/tools': 'Free browser audio tools',
  '/tools/audio-trimmer': 'Audio trimmer',
  '/tools/microphone-test': 'Microphone and level test',
  '/tools/discord-setup': 'Discord and virtual cable setup',
}

const test = base.extend({
  launchOptions: [async ({ launchOptions }, use, workerInfo) => {
    // Chromium's built-in fake microphone alternates between beeps and silence.
    await mkdir(workerInfo.project.outputDir, { recursive: true })
    const directory = await mkdtemp(join(workerInfo.project.outputDir, 'fake-mic-'))
    const audioFile = join(directory, 'steady-tone.wav')
    await writeFile(audioFile, syntheticWav(2, 48_000).buffer)
    try {
      await use({
        ...launchOptions,
        args: [
          ...(launchOptions.args ?? []),
          '--use-fake-device-for-media-stream',
          '--use-fake-ui-for-media-stream',
          '--use-file-for-fake-audio-capture=' + audioFile,
        ],
      })
    } finally {
      await unlink(audioFile)
      await rmdir(directory)
    }
  }, { scope: 'worker' }],
})

test.beforeEach(async ({ context }) => {
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    return url.origin === origin && route.request().method() === 'GET' && !url.pathname.startsWith('/.netlify/')
      ? route.continue()
      : route.abort()
  })
  await context.addInitScript(() => {
    window.toolTestRequests = 0
    window.toolTestStreams = []
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      window.toolTestRequests++
      const stream = await getUserMedia(constraints)
      window.toolTestStreams.push(stream)
      return stream
    }
  })
})

function syntheticWav(seconds: number, rate = 8000) {
  const samples = Float32Array.from({ length: seconds * rate }, (_, frame) => .4 * Math.sin(2 * Math.PI * frame * 440 / rate))
  return { name: 'sine.wav', mimeType: 'audio/wav', buffer: Buffer.from(encodeWav([samples], rate)) }
}

test('trimmer accepts keyboard, number and pointer edits, previews and exports local WAV', async ({ page }) => {
  await page.goto('/tools/audio-trimmer')
  const input = page.getByLabel('Open audio file')
  await expect(input).toBeEnabled()
  const requests: string[] = []
  page.on('request', (request) => {
    if (/^https?:/.test(request.url())) requests.push(request.url())
  })
  await input.setInputFiles(syntheticWav(2))
  const start = page.getByRole('slider', { name: 'Start handle' })
  await expect(start).toBeVisible()
  await start.press('ArrowRight')
  await expect(start).toHaveAttribute('aria-valuetext', '0.0100 seconds')
  const wave = await page.locator('.tool-wave-editor').boundingBox()
  if (!wave) throw new Error('Missing waveform')
  await page.mouse.move(wave.x + wave.width * .01, wave.y + 15)
  await page.mouse.down()
  await page.mouse.move(wave.x + wave.width * .12, wave.y + 15, { steps: 5 })
  await page.mouse.up()
  await expect(page.getByLabel('Start time (seconds)')).not.toHaveValue('0.01')
  await page.getByLabel('Start time (seconds)').fill('0.25')
  await page.getByLabel('End time (seconds)').fill('1.25')
  await expect(page.getByText('Selection length · 1.000 s')).toBeVisible()
  await page.getByLabel('Fade in (seconds)').fill('0.1')
  await page.getByLabel('Fade out (seconds)').fill('0.1')
  await page.getByRole('checkbox', { name: /Normalize peak/ }).check()
  await page.getByRole('button', { name: 'Preview selection' }).click()
  await expect(page.getByRole('button', { name: 'Stop preview' })).toBeVisible()
  await page.getByRole('button', { name: 'Stop preview' }).click()
  const downloadPromise = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download WAV' }).click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toBe('sine-trimmed.wav')
  const wav = await readFile(await download.path())
  expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
  expect(wav.readUInt16LE(22)).toBe(1)
  expect(wav.readUInt32LE(40)).toBe(wav.readUInt32LE(24) * 2)
  expect(wav.readInt16LE(44)).toBe(0)
  expect(wav.readInt16LE(wav.length - 2)).toBe(0)
  expect(requests).toEqual([])
})

test('trimmer reports file size, duration and decode errors', async ({ page }) => {
  await page.goto('/tools/audio-trimmer')
  const input = page.getByLabel('Open audio file')
  await expect(input).toBeEnabled()
  await input.setInputFiles({ name: 'large.wav', mimeType: 'audio/wav', buffer: Buffer.alloc(25 * 1024 * 1024 + 1) })
  await expect(page.getByRole('alert')).toHaveText(/25 MiB/)
  await input.setInputFiles(syntheticWav(121))
  await expect(page.getByRole('alert')).toHaveText(/120 seconds/)
  await input.setInputFiles({ name: 'invalid.wav', mimeType: 'audio/wav', buffer: Buffer.from('invalid') })
  await expect(page.getByRole('alert')).toHaveText(/could not read|could not decode/)
})

test('microphone starts only on demand, meters fake audio, records, plays and releases its track', async ({ page, context }) => {
  await context.grantPermissions(['microphone'], { origin })
  await page.goto('/tools/microphone-test')
  const start = page.getByRole('button', { name: 'Start microphone' })
  await expect(start).toBeEnabled()
  expect(await page.evaluate(() => window.toolTestRequests)).toBe(0)
  const requests: string[] = []
  page.on('request', (request) => {
    if (/^https?:/.test(request.url())) requests.push(request.url())
  })
  await start.click()
  await expect(page.getByText('Microphone is live.')).toBeVisible()
  await expect(page.getByText(/^[-\d.]+ dBFS$/)).toHaveCount(2)
  await expect(page.getByText('No clipping detected')).toBeVisible()
  await page.getByRole('button', { name: 'Record a 5-second sample' }).click()
  await expect(page.getByText('Recording sample…')).toBeVisible()
  const sample = page.locator('audio')
  await expect(sample).toBeVisible({ timeout: 9_000 })
  await expect.poll(() => sample.evaluate((el: HTMLAudioElement) => el.readyState)).toBeGreaterThan(1)
  await sample.evaluate((el: HTMLAudioElement) => el.play())
  await page.getByRole('button', { name: 'Stop microphone' }).click()
  await expect(page.getByText('Microphone is off.')).toBeVisible()
  expect(await page.evaluate(() => window.toolTestStreams.flatMap((stream) => stream.getTracks().map(track => track.readyState)))).toEqual(['ended'])
  await expect(sample).toHaveJSProperty('paused', true)
  expect(requests).toEqual([])
})

test('microphone cancellation stops a stream granted after leaving the tool', async ({ page, context }) => {
  await context.grantPermissions(['microphone'], { origin })
  await page.goto('/tools/microphone-test')
  const start = page.getByRole('button', { name: 'Start microphone' })
  await expect(start).toBeEnabled()
  await page.evaluate(() => {
    const getUserMedia = navigator.mediaDevices.getUserMedia
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      await new Promise(resolve => window.setTimeout(resolve, 500))
      return getUserMedia(constraints)
    }
  })
  await start.click()
  await expect(page.getByText('Waiting for microphone permission…')).toBeVisible()
  await page.getByRole('link', { name: 'All browser tools' }).click()
  await expect(page.getByRole('heading', { name: pages['/tools'] })).toBeVisible()
  await expect.poll(() => page.evaluate(() => window.toolTestStreams.flatMap(stream => stream.getTracks().map(track => track.readyState)))).toEqual(['ended'])
})

test('microphone denial explains how to restore permission', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Denied', 'NotAllowedError'))
  })
  await page.goto('/tools/microphone-test')
  await page.getByRole('button', { name: 'Start microphone' }).click()
  await expect(page.getByRole('alert')).toContainText('site’s browser permissions')
  await expect(page.getByRole('button', { name: 'Start microphone' })).toBeEnabled()
})

test('Discord helper branches by goal and installation, with keyboard controls', async ({ page }) => {
  await page.goto('/tools/discord-setup')
  const goal = page.getByLabel('What do you want to do?')
  await expect(goal).toBeEnabled()
  await expect(page.getByText('Let’s Check', { exact: true })).toBeVisible()
  await goal.press('ArrowDown')
  const show = page.getByRole('button', { name: 'Show steps' })
  await show.press('Enter')
  await expect(page.getByRole('heading', { name: 'Send my microphone and soundboard pads to Discord' })).toBeFocused()
  await expect(page.getByRole('link', { name: 'VB-Audio', exact: true })).toBeVisible()
  await expect(page.getByText(/choose your headphones by name/)).toBeVisible()
  await expect(page.getByText('CABLE Input', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('CABLE Output', { exact: true }).first()).toBeVisible()
  await page.getByRole('checkbox', { name: /VB-CABLE is installed/ }).check()
  await show.click()
  await expect(page.getByRole('link', { name: 'VB-Audio', exact: true })).toHaveCount(0)
  await goal.selectOption('echo')
  await show.click()
  await expect(page.getByRole('heading', { name: 'Fix echo or doubled audio' })).toBeFocused()
  await expect(page.getByText('Hear myself', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => window.toolTestRequests)).toBe(0)
})

for (const [path, title] of Object.entries(pages)) {
  test('tool metadata, prerender and mobile accessibility ' + path, async ({ page, request }) => {
    const response = await request.get(path)
    expect(response.status()).toBe(200)
    const html = await response.text()
    expect(html).toContain('data-prerendered-path="' + path + '"')
    expect(html).toContain('https://slipupclipz.com' + path + '"')
    expect(html).toContain('<title>' + title + ' · SlipUpClipz</title>')
    expect(html).toMatch(/href="\/assets\/tools-[^"]+\.css"/)
    await page.setViewportSize({ width: 320, height: 800 })
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(path)
    await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()
    expect(axe.violations.map((violation) => [violation.id, violation.nodes.map(node => node.target)])).toEqual([])
    expect(errors).toEqual([])
  })
}

test('home discovers all tools without loading their code or stylesheet', async ({ page, request }) => {
  const assets: string[] = []
  page.on('request', (req) => { if (req.url().includes('/assets/')) assets.push(req.url()) })
  await page.goto('/')
  expect(assets.filter((url) => /tools-|TrimmerPage|MicrophonePage|DiscordSetupPage|audioProcessing|ToolLayout|ToolsPage/.test(url))).toEqual([])
  await page.getByRole('link', { name: 'Free Browser Tools', exact: true }).click()
  await expect(page.getByRole('heading', { name: pages['/tools'] })).toBeVisible()
  await page.getByRole('link', { name: /Trim audio/ }).click()
  await expect(page.getByLabel('Open audio file')).toBeEnabled()
  const xml = await (await request.get('/sitemap.xml')).text()
  for (const path of Object.keys(pages)) expect(xml).toContain('<loc>https://slipupclipz.com' + path + '</loc>')
})
