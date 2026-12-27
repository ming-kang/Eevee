import { execFileSync } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Pack, WriteEntry } from "tar";
import { LAYERS, type Layer, TARGET } from "../packages/engine/src/release.ts";

type Source = { path: string; file: string | Buffer; executable?: boolean };

async function filesIn(root: string, path = ""): Promise<Source[]> {
  const files: Source[] = [];
  for (const entry of await readdir(join(root, path), { withFileTypes: true })) {
    if (entry.name === ".bin" || entry.name === ".package-lock.json") continue;
    const name = path ? `${path}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await filesIn(root, name)));
    else if (entry.isFile()) files.push({ path: name, file: join(root, name) });
    else throw new Error(`Refusing to archive non-regular file: ${name}`);
  }
  return files;
}

async function writeArchive(output: string, files: Source[]) {
  if (!files.length) throw new Error(`Empty layer: ${output}`);
  // Identical inputs must produce the same digest across clean CI machines.
  const mtime = new Date(0);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  async function* entries() {
    for (const { path, file, executable } of files) {
      yield new WriteEntry(
        {
          path,
          type: "File",
          mode: executable ? 0o755 : 0o644,
          mtime,
          uid: 0,
          gid: 0,
          uname: "",
          gname: "",
        },
        typeof file === "string" ? await readFile(file) : file,
      );
    }
  }
  const pack = new Pack({ gzip: { portable: true }, mtime });
  pack.add(entries());
  pack.end();
  await pipeline(pack, createWriteStream(output));
}

function installDependencies(cwd: string) {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error("Run via npm run release:pack -- <directory>");
  execFileSync(
    process.execPath,
    [npm, "ci", "--workspaces=false", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
    {
      cwd,
      windowsHide: true,
      stdio: "inherit",
    },
  );
}

export async function packageRelease({
  outputDir,
  repoRoot = resolve(import.meta.dirname, ".."),
  execPath = process.execPath,
  license = process.env.NODE_LICENSE_FILE,
  runNpmCi = installDependencies,
}: {
  outputDir: string;
  repoRoot?: string;
  execPath?: string;
  license?: string;
  runNpmCi?: (cwd: string) => void | Promise<void>;
}) {
  const dist = join(repoRoot, "dist");
  for (const file of ["cli.js", "cli-runtime.js", "web/index.html"]) {
    if (!(await stat(join(dist, file))).isFile()) throw new Error(`Missing dist/${file}`);
  }
  const runtime: Source[] = [
    { path: process.platform === "win32" ? "node.exe" : "node", file: execPath, executable: true },
  ];
  const nodeLicense =
    license ||
    [join(dirname(execPath), "LICENSE"), join(dirname(execPath), "..", "LICENSE")].find(existsSync);
  if (nodeLicense) runtime.push({ path: "LICENSE.node", file: nodeLicense });
  const app: Source[] = [
    { path: "LICENSE", file: join(repoRoot, "LICENSE") },
    { path: "CHANGELOG.md", file: join(repoRoot, "CHANGELOG.md") },
    { path: "package.json", file: Buffer.from('{"private":true,"type":"module"}\n') },
  ];
  const fonts: Source[] = [];
  for (const source of await filesIn(dist)) {
    const isFont = /^web\/.*\.(woff2?|ttf|otf|pfb)$/i.test(source.path);
    (isFont ? fonts : app).push(source);
  }
  const stage = await mkdtemp(join(tmpdir(), "eevee-release-pack-"));
  try {
    for (const file of ["package.json", "package-lock.json"])
      await copyFile(join(repoRoot, file), join(stage, file));
    await runNpmCi(stage);
    const dependencies = await filesIn(stage, "node_modules");
    const layers: Record<Layer, Source[]> = { runtime, dependencies, fonts, app };
    const names = LAYERS.map((layer) => `${layer}-${TARGET}.tar.gz`);
    for (const layer of LAYERS) {
      await writeArchive(join(stage, `${layer}-${TARGET}.tar.gz`), layers[layer]);
    }
    await mkdir(outputDir, { recursive: true });
    if ((await readdir(outputDir)).some((name) => !names.includes(name)))
      throw new Error(`Unexpected files in ${outputDir}`);
    for (const name of names) await copyFile(join(stage, name), join(outputDir, name));
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (import.meta.main) {
  const outputDir = process.argv[2];
  if (!outputDir || process.argv.length !== 3)
    throw new Error("Usage: npm run release:pack -- <directory>");
  await packageRelease({ outputDir });
}
