import { defineConfig } from 'astro/config'
import react from '@astrojs/react'

export default defineConfig({
  output: 'static',
  i18n: { defaultLocale: 'en', locales: ['en', 'ja'] },
  outDir: process.env.PORTFOLIO_OUTPUT || './dist',
  integrations: [react()],
  trailingSlash: 'always',
  devToolbar: { enabled: false },
  vite: {
    server: { fs: { deny: ['.env', '.env.*', '**/.git/**', '**/.runtime/**', '**/scripts/**'] } },
  },
})
