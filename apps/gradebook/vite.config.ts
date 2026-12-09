import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { tanstackStart } from '@tanstack/react-start/plugin/vite'

import { modulus, modulusNitroOptions } from '@modulus-learning/host-tanstack-start/vite'
import tailwindcss from '@tailwindcss/vite'
import viteReact from '@vitejs/plugin-react'
import { nitro } from 'nitro/vite'
import { defineConfig, loadEnv } from 'vite'

// Dependencies such as @base-ui/react and @tanstack/react-router mark their
// modules `'use client'`, a React Server Components directive with no meaning in
// this app. The bundler warns once per module that it drops it. Silence exactly
// that warning, for files under node_modules only; every other warning passes.
type BundlerWarning = { code?: string; message: string; id?: string }
const onwarn = (warning: BundlerWarning, warn: (warning: BundlerWarning) => void) => {
  const fromDependency = /node_modules/.test(warning.id ?? warning.message)
  if (
    warning.code === 'MODULE_LEVEL_DIRECTIVE' &&
    warning.message.includes('"use client"') &&
    fromDependency
  ) {
    return
  }
  warn(warning)
}

// The dev server runs on plain HTTP at localhost unless a machine opts in to
// HTTPS. Canvas will not launch an LTI tool over plain HTTP, so an LTI
// development machine sets these in its gitignored `.env.local`:
//
//   DEV_HTTPS=true
//   DEV_HOST=modulus.local                (optional)
//   DEV_HTTPS_KEY=./certs/local.key       (optional; this is the default)
//   DEV_HTTPS_CERT=./certs/local.crt      (optional; this is the default)
//
// Vite does not load `.env*` files into `process.env` before reading this
// config, so they are loaded here. Only `DEV_*` variables are loaded: Vite
// logs the loaded set under `DEBUG=vite:env`, and the rest of `.env.local` and
// the process environment hold secrets. Cert paths resolve from this directory.
type DevServer = { host?: string; https?: { key: Buffer; cert: Buffer } }
const devServer = (mode: string): DevServer => {
  const env = loadEnv(mode, import.meta.dirname, 'DEV_')
  const host = env.DEV_HOST || undefined
  if (env.DEV_HTTPS !== 'true') return { host }
  const read = (path: string) => readFileSync(resolve(import.meta.dirname, path))
  return {
    host,
    https: {
      key: read(env.DEV_HTTPS_KEY || './certs/local.key'),
      cert: read(env.DEV_HTTPS_CERT || './certs/local.crt'),
    },
  }
}

export default defineConfig(({ command, mode }) => ({
  server: { port: 3000, ...(command === 'serve' ? devServer(mode) : {}) },
  resolve: {
    tsconfigPaths: true,
  },
  // Tailwind runs through @tailwindcss/vite; no PostCSS config is picked up.
  css: { postcss: { plugins: [] } },
  // `public/assets/` already exists, so hashed build assets go to `/_build/`.
  build: { assetsDir: '_build', rolldownOptions: { onwarn } },
  plugins: [
    modulus(),
    nitro(
      modulusNitroOptions({
        preset: 'node',
        rolldownConfig: { onwarn },
      })
    ),
    tailwindcss(),
    tanstackStart(),
    viteReact(),
  ],
  clearScreen: false,
}))
