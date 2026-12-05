import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      // API_PROXY_TARGET is set by docker-compose.yml (local test mode)
      '/api': process.env.API_PROXY_TARGET || 'http://localhost:3001',
    },
  },
});
