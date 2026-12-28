import { defineConfig } from 'vite'

// base: './' → rutas relativas, funciona en GitHub Pages (usuario.github.io/repo/) sin configuración extra.
export default defineConfig({
  base: './',
  build: {
    outDir: 'dist',
    assetsInlineLimit: 4096,
  },
})
