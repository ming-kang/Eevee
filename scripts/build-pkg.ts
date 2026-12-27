import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";
import { assertVersion } from "../packages/engine/src/release.ts";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const cliEntry = join(root, "apps", "cli", "dist", "index.js");
const webDist = join(root, "apps", "web", "dist");
const outDir = join(root, "dist");

if (!existsSync(cliEntry)) {
  throw new Error(
    `CLI build output is missing: ${relative(root, cliEntry)}. Run tsc -b tsconfig.build.json first.`,
  );
}
if (!existsSync(join(webDist, "index.html"))) {
  throw new Error(
    `Web build output is missing: ${relative(root, webDist)}. Run npm run build --workspace=@eevee/web first.`,
  );
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

function isExternalSpecifier(id: string): boolean {
  if (id.startsWith(".") || id.startsWith("/") || id.startsWith("\0")) return false;
  if (/^[A-Za-z]:[\\/]/.test(id)) return false;
  if (isBuiltin(id)) return true;
  if (id === "@eevee" || id.startsWith("@eevee/")) return false;
  return true;
}

function buildVersion(): string {
  const version = process.env.EEVEE_VERSION;
  if (version) {
    assertVersion(version);
    return version;
  }
  try {
    const revision = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return `dev-${revision.trim()}`;
  } catch {
    return "dev";
  }
}

const result = await build({
  transform: { define: { __EEVEE_VERSION__: JSON.stringify(buildVersion()) } },
  input: { "cli-runtime": cliEntry },
  platform: "node",
  cwd: root,
  external: isExternalSpecifier,
  output: {
    dir: outDir,
    format: "esm",
    entryFileNames: "[name].js",
    chunkFileNames: "chunks/[name]-[hash].js",
    minify: false,
  },
});

const leakedWorkspaceImports = new Set<string>();
let totalBytes = 0;
for (const chunk of result.output) {
  if (chunk.type === "chunk") {
    totalBytes += Buffer.byteLength(chunk.code, "utf8");
    for (const imported of [...chunk.imports, ...chunk.dynamicImports]) {
      if (imported.startsWith("@eevee/")) leakedWorkspaceImports.add(imported);
    }
  }
}
if (leakedWorkspaceImports.size > 0) {
  throw new Error(
    `Package bundle still references internal workspaces: ${[...leakedWorkspaceImports].sort().join(", ")}`,
  );
}

const launcher = `#!/usr/bin/env node
import { enableCompileCache } from "node:module";
import { fileURLToPath } from "node:url";

enableCompileCache();
const { runCli } = await import("./cli-runtime.js");
await runCli(process.argv.slice(2), process.env, fileURLToPath(import.meta.url));
`;
const cliPath = join(outDir, "cli.js");
writeFileSync(cliPath, launcher);
chmodSync(cliPath, 0o755);

cpSync(webDist, join(outDir, "web"), {
  recursive: true,
  filter: (source) => !source.endsWith(".map"),
});

const mib = ((totalBytes + Buffer.byteLength(launcher, "utf8")) / (1024 * 1024)).toFixed(2);
console.log(`Built ${relative(root, outDir)} (${result.output.length + 1} JS files, ${mib} MiB)`);
