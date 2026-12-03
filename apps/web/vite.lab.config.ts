import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';

// Berichtsseite des Setup-Labors (lab.html, LAB-3) als eigener Build: das Bundle der Chart-Seite (vite.config.ts,
// index.html) bleibt dadurch byte-gleich – keine gemeinsamen Chunks, kein Mehrgewicht. `npm run build` baut erst die
// Chart-Seite (leert dist/), dann diese Seite nach dist/lab.html + dist/assets/lab-*.{js,css} (ohne dist/ zu leeren).
// Entwicklung: der Dev-Server der Chart-Seite (vite.config.ts) liefert lab.html ebenfalls aus (http://…/lab.html);
// die Laborendpunkte kommen dann von der echten API (API_PROXY), die Fixture-API kennt sie nicht.
export default defineConfig({
  plugins: [svelte()],
  build: {
    emptyOutDir: false,
    rollupOptions: {
      input: { lab: 'lab.html' },
      output: {
        entryFileNames: 'assets/lab-[hash].js',
        chunkFileNames: 'assets/lab-[hash].js',
        assetFileNames: 'assets/lab-[hash][extname]',
      },
    },
  },
});
