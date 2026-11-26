import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
const { createDesktopPreview } = createRequire(import.meta.url)('../../tests/cloud-ai/desktop-preview.cjs')

const root = fileURLToPath(new URL('../../', import.meta.url))
const port = 5178
const host = `127.0.0.1:${port}`
const prefix = '/__desktop-cloud-preview'

export default defineConfig(({ command }) => {
  if (command !== 'serve') throw new Error('The Cloud AI simulation can only run as a local preview.')
  return {
    root,
    server: {
      host: '127.0.0.1', port, strictPort: true, cors: false, hmr: false,
      fs: {
        strict: true,
        allow: [
          fileURLToPath(new URL('../../src', import.meta.url)),
          fileURLToPath(new URL('../../shared', import.meta.url)),
          fileURLToPath(new URL('../../node_modules', import.meta.url)),
          fileURLToPath(new URL('.', import.meta.url)),
          fileURLToPath(new URL('../gpu-smoke/reference.espeak-ng.wav', import.meta.url)),
        ],
        deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/node_modules/.tmp/**'],
      },
    },
    optimizeDeps: { noDiscovery: true, include: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'] },
    resolve: { alias: { '@shared': fileURLToPath(new URL('../../shared', import.meta.url)) } },
    plugins: [
      react(),
      {
        name: 'offline-cloud-ai-preview',
        async configureServer(server) {
          const sample = readFileSync(new URL('../gpu-smoke/reference.espeak-ng.wav', import.meta.url))
          const dispatch = await createDesktopPreview(sample, undefined, true)
          const reconcile = setInterval(() => void dispatch.reconcile().catch(() => {}), 1000)
          reconcile.unref()
          server.httpServer?.once('close', () => clearInterval(reconcile))
          server.middlewares.use(async (req, res, next) => {
            if (req.headers.host !== host) return res.writeHead(403).end()
            if (!req.url?.startsWith(`${prefix}/`)) {
              if (req.url === '/' || req.url?.startsWith('/?')) {
                return res.writeHead(302, { Location: '/tools/desktop-cloud-preview/' }).end()
              }
              return next()
            }
            if (req.headers['sec-fetch-site'] !== 'same-origin'
              || (req.headers.origin && req.headers.origin !== `http://${host}`)) {
              res.statusCode = 403
              return res.end()
            }
            if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) {
              res.statusCode = 413
              return res.end()
            }
            try {
              const reply = await dispatch(req.method, req.url.slice(prefix.length),
                req.headers['x-slipupclipz-preview-consent'] === 'synthetic-reference')
              res.writeHead(reply.statusCode, { ...reply.headers, 'Cache-Control': 'no-store' })
              res.end(reply.isBase64Encoded ? Buffer.from(reply.body, 'base64') : reply.body)
            } catch {
              res.writeHead(503, { 'Cache-Control': 'no-store' }).end()
            }
          })
        },
      },
    ],
  }
})
