import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // In development the API runs separately; in production FastAPI serves this build.
    proxy: { '/api': 'http://localhost:8000' },
  },
  build: { outDir: '../backend/app/static', emptyOutDir: true },
})
