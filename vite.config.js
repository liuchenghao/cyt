import { defineConfig } from 'vite'

export default defineConfig({
  clearScreen: false,
  server: {
    port: 14720,
    strictPort: true,
  },
  envPrefix: ['VITE_', 'TAURI_'],
  build: {
    target: 'esnext',
    minify: false,
    sourcemap: true,
  },
})
