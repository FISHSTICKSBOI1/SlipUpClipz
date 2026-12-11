import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createElement, StrictMode } from 'react'
import { renderToString } from 'react-dom/server'
import { StaticRouter } from 'react-router-dom'
import { build } from 'vite'

const rootPlaceholder = '<div id="root"></div>'

export async function renderWebsite(outputDir, App, preloadDeferredPage) {
  const template = readFileSync(path.join(outputDir, 'index.html'), 'utf8')
  const sitemap = readFileSync(path.join(outputDir, 'sitemap.xml'), 'utf8')
  const routes = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, url]) => new URL(url).pathname)
  if (!routes.length || !template.includes(rootPlaceholder)) {
    throw new Error('Prerendering requires the built HTML template and a nonempty sitemap')
  }

  const pages = []
  for (const route of [...routes, '/404']) {
    await preloadDeferredPage(route)
    const page = renderToString(
      createElement('div', { id: 'root', 'data-prerendered-path': route },
        createElement(StrictMode, null,
          createElement(StaticRouter, { location: route }, createElement(App)),
        ),
      ),
    )
    // React emits hoisted metadata and image preloads before the root element.
    const rootStart = page.indexOf('<div id="root"')
    if (rootStart < 0) throw new Error(`Missing prerendered root for ${route}`)
    const html = template
      .replace('</head>', () => `${page.slice(0, rootStart)}\n  </head>`)
      .replace(rootPlaceholder, () => page.slice(rootStart))
    // Netlify serves these HTML files at their extensionless URLs.
    const file = route === '/' ? 'index.html' : `${decodeURIComponent(route.slice(1))}.html`
    pages.push({ route, file: path.join(outputDir, file), html })
  }

  for (const { route, file, html } of pages) {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, html, { encoding: 'utf8', flag: route === '/' ? 'w' : 'wx' })
  }
}

export async function prerenderWebsite(root) {
  const outputDir = path.join(root, 'dist-website')
  const serverDir = mkdtempSync(path.join(outputDir, '.prerender-'))
  try {
    await build({
      configFile: path.join(root, 'website/vite.config.ts'),
      configLoader: 'runner',
      build: {
        ssr: path.join(root, 'website/src/App.tsx'),
        outDir: serverDir,
        copyPublicDir: false,
        rollupOptions: { output: { entryFileNames: 'app.mjs' } },
      },
    })
    const { App, preloadDeferredPage } = await import(pathToFileURL(path.join(serverDir, 'app.mjs')).href)
    await renderWebsite(outputDir, App, preloadDeferredPage)
  } finally {
    rmSync(serverDir, { recursive: true, force: true })
  }
}
