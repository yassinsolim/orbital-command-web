import { defineConfig } from 'vite';

// Relative base: the same build runs on GitHub Pages under /orbital-command-web/ and on a local server.
export default defineConfig({
  base: './',
  build: { target: 'es2022', chunkSizeWarningLimit: 900 },
});
