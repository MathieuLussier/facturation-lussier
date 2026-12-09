/// <reference types="vitest/config" />
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { normalizePath } from 'vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';

const require = createRequire(import.meta.url);
const pdfjsDir = normalizePath(dirname(require.resolve('pdfjs-dist/package.json')));

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    viteStaticCopy({
      targets: ['cmaps', 'iccs', 'standard_fonts', 'wasm'].map((dir) => ({
        src: `${pdfjsDir}/${dir}`,
        dest: 'pdfjs',
      })),
    }),
  ],
  resolve: {
    alias: [{ find: /^pdfjs-dist$/, replacement: `${pdfjsDir}/legacy/build/pdf.mjs` }],
  },
  // Préoptimise l'import différé pour éviter un rechargement au premier aperçu en dev.
  optimizeDeps: { include: ['pdfjs-dist'] },
  server: {
    port: 4000,
    proxy: {
      '/api': {
        target: 'http://localhost:4001',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
  },
});
