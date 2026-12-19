import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': `http://127.0.0.1:${process.env.API_PORT || 4317}` },
    // Saving a chapter must not reload the app: only watch the app's own code.
    watch: { ignored: ['**/sample-story/**', '**/.history/**', '**/.chats/**', '**/server/**', '**/.env*', '**/settings.json'] },
  },
});
