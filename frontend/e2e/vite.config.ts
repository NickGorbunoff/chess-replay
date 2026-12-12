import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { testApiPrefix, testOrigin } from './test-server';

const address = new URL(testOrigin);

export default defineConfig({
  envDir: false,
  define: { 'import.meta.env.VITE_API_BASE_URL': JSON.stringify(testApiPrefix) },
  plugins: [
    react(),
    {
      name: 'playwright-no-api-upstream',
      configureServer(server) {
        server.middlewares.use(testApiPrefix, (_request, response) => {
          response.statusCode = 502;
          response.end('Unexpected Playwright API request. No upstream is configured.');
        });
      },
    },
  ],
  server: { host: address.hostname, port: Number(address.port), strictPort: true, hmr: false },
});
