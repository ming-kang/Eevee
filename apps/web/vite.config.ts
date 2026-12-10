import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = dirname(fileURLToPath(import.meta.url));
const engineTarget = process.env.EEVEE_ENGINE_URL ?? "http://127.0.0.1:13300";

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
  worker: {
    format: "es",
  },
  build: {
    assetsInlineLimit(filePath) {
      return filePath.endsWith(".woff2") ? false : undefined;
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
          ],
        },
      },
    },
  },
});
