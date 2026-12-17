import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Ajustar 'base' al nombre exacto del repositorio en GitHub Pages (ej. '/eventos-salsa/')
export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
