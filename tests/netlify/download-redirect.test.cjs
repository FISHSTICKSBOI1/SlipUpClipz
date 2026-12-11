const { execFileSync } = require('node:child_process')
const { existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { describe, it } = require('node:test')
const { pathToFileURL } = require('node:url')
const assert = require('node:assert/strict')

function redirectRules(source) {
  return source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
}

describe('download redirect', () => {
  it('keeps the current setup executable and ignores blockmaps', async () => {
    const originalFetch = global.fetch
    global.fetch = async () => ({
      ok: true,
      async json() {
        return {
          assets: [
            {
              name: 'SlipUpClipz-Setup-0.1.5.exe.blockmap',
              browser_download_url: 'https://example.invalid/blockmap',
            },
            {
              name: 'SlipUpClipz-Setup-0.1.5.exe',
              browser_download_url:
                'https://github.com/FISHSTICKSBOI1/SlipUpClipz/releases/download/v0.1.5/SlipUpClipz-Setup-0.1.5.exe',
            },
          ],
        }
      },
    })
    try {
      const mod = await import('../../netlify/functions/download-latest.js')
      const result = await mod.handler()
      assert.equal(result.statusCode, 302)
      assert.equal(
        result.headers.Location,
        'https://github.com/FISHSTICKSBOI1/SlipUpClipz/releases/download/v0.1.5/SlipUpClipz-Setup-0.1.5.exe',
      )
    } finally {
      global.fetch = originalFetch
    }
  })

  it('sends /download/latest to the installer function before the 404 catch-all', () => {
    const rules = redirectRules(readFileSync(join(__dirname, '../../website/public/_redirects'), 'utf8'))
    const downloadIndex = rules.findIndex((line) => line.startsWith('/download/latest'))
    const notFoundIndex = rules.findIndex((line) => line.startsWith('/*'))
    assert.ok(downloadIndex >= 0)
    assert.ok(notFoundIndex > downloadIndex)
    assert.match(rules[downloadIndex], /\/\.netlify\/functions\/download-latest/)
    assert.match(rules[downloadIndex], /302!/)
    assert.match(rules[notFoundIndex], /^\/\*\s+\/404\.html\s+404$/)
  })
})

it('publishes the AdSense and crawler files with every indexable route', async () => {
  const root = join(__dirname, '../..')
  execFileSync(process.execPath, [join(root, 'scripts/build-website.mjs')], { cwd: root })
  const outputDir = join(root, 'dist-website')
  const readOutput = (file) => readFileSync(join(outputDir, file), 'utf8')

  assert.equal(readOutput('ads.txt').replaceAll('\r\n', '\n'), 'google.com, pub-6146146272181708, DIRECT, f08c47fec0942fa0\n')
  assert.equal(readOutput('robots.txt').replaceAll('\r\n', '\n'), 'User-agent: *\nAllow: /\n\nSitemap: https://slipupclipz.com/sitemap.xml\n')
  const html = readOutput('index.html')
  const head = html.match(/<head>[\s\S]*?<\/head>/)?.[0] ?? ''
  assert.match(head, /<meta name="google-adsense-account" content="ca-pub-6146146272181708">/)
  assert.doesNotMatch(html, /adsbygoogle/)

  const { tsImport } = require('tsx/esm/api')
  const { HELP_ARTICLES } = await tsImport('../../website/src/data/helpArticles.ts', pathToFileURL(__filename).href)
  const pagePaths = [
    '/', '/features', '/how-it-works', '/pricing', '/download', '/help', '/contact',
    '/faq', '/changelog', '/privacy', '/terms', '/refund', '/cookies',
    '/tools', '/tools/audio-trimmer', '/tools/microphone-test', '/tools/discord-setup',
  ]
  const expectedUrls = [
    ...pagePaths,
    ...HELP_ARTICLES.map(({ slug }) => `/help/${encodeURIComponent(slug)}`),
  ].map((routePath) => `https://slipupclipz.com${routePath}`)
  const sitemap = readOutput('sitemap.xml')
  assert.match(sitemap, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/)
  const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1])
  assert.deepEqual(urls.sort(), expectedUrls.sort())

  for (const url of urls) {
    const route = new URL(url).pathname
    if (route === '/') continue
    const outputPath = decodeURIComponent(route.slice(1))
    const file = `${outputPath}.html`
    assert.ok(readOutput(file).includes(`data-prerendered-path="${route}"`), `Expected prerendered HTML in ${file}`)
    assert.ok(!existsSync(join(outputDir, outputPath, 'index.html')), `Unexpected directory index for ${route}`)
  }
})
