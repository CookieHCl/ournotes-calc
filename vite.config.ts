import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig(({ mode }) => {
  const base = mode === 'production' ? '/ournotes-calc/' : '/';
  return {
    base,
    plugins: [
      react(),
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: [
          'icon.svg',
          'apple-touch-icon.png',
          'pwa-192x192.png',
          'pwa-512x512.png',
          'pwa-maskable-512x512.png',
        ],
        devOptions: {
          enabled: true,
        },
        manifest: {
          id: base,
          name: 'Our Notes 격주 아레나 계산기',
          short_name: '격주 계산기',
          description: 'BanG Dream! Our Notes 격주 아레나 5밴드×3규칙 15덱 고속 계산기 (Powered by Haneoka)',
          theme_color: '#0b0e14',
          background_color: '#0b0e14',
          display: 'standalone',
          orientation: 'any',
          start_url: base,
          scope: base,
          lang: 'ko',
          icons: [
            {
              src: 'pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: 'pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: 'pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
            {
              src: 'icon.svg',
              sizes: 'any',
              type: 'image/svg+xml',
              purpose: 'any',
            },
          ],
        },
        workbox: {
          globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
          runtimeCaching: [
            {
              urlPattern: /^https:\/\/haneoka\.org\/tools\/engine\/.*\.wasm$/,
              handler: 'CacheFirst',
              options: {
                cacheName: 'haneoka-wasm-v1',
                expiration: { maxEntries: 4, maxAgeSeconds: 60 * 60 * 24 * 30 },
                cacheableResponse: { statuses: [0, 200] },
              },
            },
            {
              urlPattern: /^https:\/\/haneoka\.org\/tools\/assets\/.*\.wasm$/,
              handler: 'CacheFirst',
              options: {
                cacheName: 'haneoka-wasm-v1',
                expiration: { maxEntries: 4, maxAgeSeconds: 60 * 60 * 24 * 30 },
                cacheableResponse: { statuses: [0, 200] },
              },
            },
            {
              urlPattern: /^https:\/\/haneoka\.org\/assets\/.*\.(png|webp|jpg|jpeg)$/,
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: 'haneoka-images-v1',
                expiration: { maxEntries: 400, maxAgeSeconds: 60 * 60 * 24 * 14 },
                cacheableResponse: { statuses: [0, 200] },
              },
            },
            {
              urlPattern: /^https:\/\/haneoka\.org\/assets\/.*\.(json(\.gz)?|bytes)$/,
              handler: 'CacheFirst',
              options: {
                cacheName: 'haneoka-charts-v1',
                expiration: { maxEntries: 250, maxAgeSeconds: 60 * 60 * 24 * 30 },
                cacheableResponse: { statuses: [0, 200] },
              },
            },
          ],
        },
      }),
    ],
    worker: {
      format: 'es',
    },
  };
});
