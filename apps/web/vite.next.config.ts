import type { ClientRequest, IncomingMessage } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type PreviewServer, type ViteDevServer } from "vite";

const here = dirname(fileURLToPath(import.meta.url));
const localHost = /^(?:localhost|127\.0\.0\.1):\d+$/;
const engineTarget = process.env.EEVEE_ENGINE_URL ?? "http://127.0.0.1:13301";

function serveNext({ middlewares }: ViteDevServer | PreviewServer) {
  middlewares.use((request, _response, next) => {
    const [path, query] = (request.url ?? "").split("?", 2);
    if (request.method === "GET" && (path === "/" || path === "/index.html")) {
      request.url = `/next.html${query ? `?${query}` : ""}`;
    }
    next();
  });
}

export default defineConfig({
  root: here,
  cacheDir: "node_modules/.vite-next",
  optimizeDeps: { entries: ["next.html"] },
  plugins: [
    { name: "next-entry", configureServer: serveNext, configurePreviewServer: serveNext },
    react(),
    tailwindcss(),
  ],
  resolve: {
    alias: [
      { find: /^elkjs(?:\/.*)?$/, replacement: resolve(here, "src-next/no-elk.ts") },
      {
        find: /^@eevee\/protocol\/client$/,
        replacement: resolve(here, "../../packages/protocol/src/client.ts"),
      },
      { find: /^acorn$/, replacement: resolve(here, "../../node_modules/acorn/dist/acorn.mjs") },
      { find: /^@eevee\/genui$/, replacement: resolve(here, "../../packages/genui/src/index.ts") },
      {
        find: /^@eevee\/protocol$/,
        replacement: resolve(here, "../../packages/protocol/src/index.ts"),
      },
    ],
  },
  server: {
    host: "127.0.0.1",
    port: 5191,
    strictPort: false,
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
  worker: { format: "es" },
  build: {
    assetsInlineLimit(filePath) {
      return filePath.endsWith(".woff2") || filePath.includes("pdfjs-dist") ? false : undefined;
    },
    outDir: "dist-next",
    emptyOutDir: true,
    sourcemap: true,
    chunkSizeWarningLimit: 800,
    rolldownOptions: {
      input: resolve(here, "next.html"),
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
