import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const prefix = env.VITE_API_BASE_URL ?? '/api';
  if (!/^\/[a-zA-Z0-9/_-]+$/.test(prefix) || prefix.startsWith('//') || prefix.endsWith('/')) {
    throw new Error(
      'VITE_API_BASE_URL must be a same-origin path such as /api without a trailing slash',
    );
  }
  const proxy = {
    [`^${prefix}(?:/|$)`]: {
      target: env.API_PROXY_TARGET || 'http://127.0.0.1:3000',
      changeOrigin: true,
      rewrite: (path: string) => path.slice(prefix.length) || '/',
    },
  };
  return {
    plugins: [react()],
    server: { host: '127.0.0.1', strictPort: true, proxy },
    preview: { host: '127.0.0.1', strictPort: true, proxy },
  };
});
