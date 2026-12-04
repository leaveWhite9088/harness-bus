import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const backend = process.env.BACKEND_URL || 'http://127.0.0.1:8787';
const port = Number(process.env.WEB_PORT) || 5234;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
            },
            {
              name: 'vendor-markdown',
              test: /[\\/]node_modules[\\/](?:react-markdown|remark-|mdast-|micromark|unist-|hast-|vfile|property-information|devlop|decode-named-character-reference|character-entities|zwitch|ccount|markdown-table|longest-streak|html-url-attributes|space-separated-tokens|comma-separated-tokens|estree-|bail|trough|is-plain-obj|trim-lines)/,
            },
            {
              name: 'vendor-ui',
              test: /[\\/]node_modules[\\/](?:@radix-ui|lucide-react|tailwind-merge|clsx|class-variance-authority|@floating-ui|aria-hidden|react-remove-scroll|use-callback-ref|use-sidecar|get-nonce|detect-node-es)/,
            },
            {
              name: 'vendor-state',
              test: /[\\/]node_modules[\\/](?:@tanstack|zustand)[\\/]/,
            },
          ],
        },
      },
    },
  },
  server: { host: '127.0.0.1', port, strictPort: true, proxy: { '/api': { target: backend, changeOrigin: true } } },
  preview: { host: '127.0.0.1', port, strictPort: true, proxy: { '/api': { target: backend, changeOrigin: true } } },
});
