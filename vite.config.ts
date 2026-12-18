import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const emptyStub = path.resolve(__dirname, 'src/stubs/empty.ts');

export default defineConfig({
  base: './',
  resolve: {
    alias: {
      // Strip 380 KB of unused optional jsPDF HTML/SVG renderer dependencies
      html2canvas: emptyStub,
      canvg: emptyStub,
      dompurify: emptyStub,
    },
  },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: [],
      manifest: {
        name: 'Путейский Блокнот',
        short_name: 'ПШ-Блокнот',
        description:
          'Офлайн-заметки с голосовым вводом и путейским словарём для осмотров пути и ИССО',
        lang: 'ru',
        start_url: './',
        scope: './',
        display: 'standalone',
        orientation: 'portrait',
        theme_color: '#0f172a',
        background_color: '#eef2f6',
        icons: [
          {
            src: 'icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any maskable',
          },
          {
            src: 'icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        // Keep SW precache fast and lean (~1.5 MB): exclude 14 MB ORT WASM from atomic precache
        globPatterns: ['**/*.{js,css,html,ico,png,svg,mjs,ttf,webmanifest}'],
        globIgnores: ['**/ort/*.wasm', '**/ort-wasm-*.wasm'],
        runtimeCaching: [
          {
            urlPattern: /\/ort\/ort-wasm-.*\.(?:wasm|mjs)$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'ort-wasm-runtime',
              expiration: {
                maxEntries: 4,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
        ],
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
      },
      devOptions: {
        enabled: false,
      },
    }),
  ],
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['@huggingface/transformers'],
  },
});
