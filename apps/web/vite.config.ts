import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = dirname(fileURLToPath(import.meta.url));
const engineTarget = process.env.EEVEE_ENGINE_URL ?? "http://127.0.0.1:4173";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      {
        find: /^@eevee\/protocol\/client$/,
        replacement: resolve(here, "../../packages/protocol/src/client.ts"),
      },
      {
        find: /^@eevee\/protocol$/,
        replacement: resolve(here, "../../packages/protocol/src/index.ts"),
      },
    ],
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": {
        target: engineTarget,
        changeOrigin: true,
        headers: { origin: engineTarget },
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "vendor", test: /node_modules[\\/]/, maxSize: 450_000, priority: 1 },
            { name: "eevee", test: /[\\/](apps|packages)[\\/]/, maxSize: 450_000 },
          ],
        },
      },
    },
  },
});
