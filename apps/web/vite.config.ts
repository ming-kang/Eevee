import type { ClientRequest, IncomingMessage } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { workbenchFonts } from "./fonts.ts";

const here = dirname(fileURLToPath(import.meta.url));
const localHost = /^(?:localhost|127\.0\.0\.1):\d+$/;
const engineTarget = process.env.EEVEE_ENGINE_URL ?? "http://127.0.0.1:13300";

export default defineConfig({
  plugins: [react(), workbenchFonts(), tailwindcss()],
  optimizeDeps: {
    include: ["@pierre/diffs/worker/worker.js", "mammoth", "@e965/xlsx"],
  },
  resolve: {
    alias: [
      // Mermaid imports elkjs, which adds 1.6 MB under EPL or GPL.
      { find: /^elkjs(?:\/.*)?$/, replacement: resolve(here, "src/no-elk.ts") },
      {
        find: /^@eevee\/protocol\/client$/,
        replacement: resolve(here, "../../packages/protocol/src/client.ts"),
      },
      { find: /^acorn$/, replacement: resolve(here, "../../node_modules/acorn/dist/acorn.mjs") },
      {
        find: /^@eevee\/genui$/,
        replacement: resolve(here, "../../packages/genui/src/index.ts"),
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
        ws: true,
        configure(proxy) {
          const presentAsEngine = (request: ClientRequest, { headers }: IncomingMessage) => {
            if (headers.origin === `http://${headers.host}`) {
              request.setHeader("origin", engineTarget);
            }
          };
          proxy.on("proxyReq", presentAsEngine);
          proxy.on("proxyReqWs", (request, incoming) => {
            // Vite checks the Host of HTTP requests but not of WebSocket upgrades.
            if (localHost.test(incoming.headers.host ?? "")) presentAsEngine(request, incoming);
          });
          proxy.on("proxyRes", (response, request) => {
            const policy = response.headers["content-security-policy"];
            if (typeof policy === "string") {
              response.headers["content-security-policy"] = policy.replaceAll(
                new URL(engineTarget).origin,
                `http://${request.headers.host}`,
              );
            }
          });
        },
      },
    },
  },
  worker: {
    format: "es",
  },
  build: {
    assetsInlineLimit(filePath) {
      return filePath.endsWith(".woff2") || filePath.includes("pdfjs-dist") ? false : undefined;
    },
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
    // A few lazy upstream syntax grammars are single modules just under 800 kB.
    chunkSizeWarningLimit: 800,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react",
              test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
              priority: 1,
            },
            { name: "vendor", tags: ["$initial"], test: /node_modules[\\/]/ },
            { name: "shared", tags: ["$initial"], minShareCount: 2 },
          ],
        },
      },
    },
  },
});
