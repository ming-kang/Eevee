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
        configure(proxy) {
          proxy.on("proxyReq", (request, incoming) => {
            if (incoming.headers.origin === `http://${incoming.headers.host}`) {
              request.setHeader("origin", engineTarget);
            }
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
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "vendor",
              test: /node_modules[\\/](?!(?:@codemirror|@lezer|@marijn|@e965|crelt|style-mod|w3c-keyname|katex|yaml|lowlight|highlight\.js)[\\/])/,
              maxSize: 450_000,
              priority: 1,
            },
          ],
        },
      },
    },
  },
});
