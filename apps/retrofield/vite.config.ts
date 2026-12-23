import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

// Versione dell'app nell'interfaccia (lista dei progetti, segnalazioni dei problemi).
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

// Con `tauri ios dev` il telefono carica l'interfaccia dal Mac: Tauri passa in
// TAURI_DEV_HOST l'indirizzo di rete su cui Vite deve rispondere.
const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: 'ws', host, port: 5174 } : undefined,
    watch: { ignored: ['**/src-tauri/**'] },
    // La tabella dei sistemi di riferimento sta nella libreria Rust (crates/retrofield-geodesy).
    fs: { allow: ['..', '../../crates/retrofield-geodesy/data'] },
    // In sviluppo nel browser le chiamate /api vanno al server di sync locale (cargo run -p retrofield-server).
    proxy: { '/api': `http://127.0.0.1:${process.env.E2E_SERVER_PORT ?? 8787}` },
  },
  envPrefix: ['VITE_', 'TAURI_ENV_'],
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
});
