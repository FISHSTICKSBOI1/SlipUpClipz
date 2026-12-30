import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import electron from 'vite-plugin-electron/simple'
import path from 'node:path'

// The updater is compiled into main.js, so its lazy-val import must be replaced here as well as in the packaged files.
export const mainViteConfig = {
  resolve: { alias: { 'lazy-val': path.resolve(import.meta.dirname, 'build/updater-lazy/index.cjs') } },
  build: { commonjsOptions: { include: [/node_modules/, /updater-lazy/] } },
}

export default defineConfig({
  plugins: [
    react(),
    electron({
      main: {
        entry: 'electron/main.ts',
        vite: mainViteConfig,
      },
      preload: {
        input: 'electron/preload.ts',
      },
      renderer: {},
    }),
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
      '@shared': path.resolve(import.meta.dirname, 'shared'),
    },
  },
})
