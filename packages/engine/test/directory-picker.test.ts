import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createEeveeClient } from "@eevee/protocol/client";
import { listDirectories } from "../src/directory-list.ts";
import { createDirectoryPicker, type PickerCommandRunner } from "../src/directory-picker.ts";
import { Engine } from "../src/engine.ts";
import { EngineError } from "../src/engine-error.ts";
import { startEngineHttpServer } from "../src/http.ts";

test("createDirectoryPicker handles Windows selection, cancel, and busy lock", async () => {
  let resolveSlow: (() => void) | undefined;
  let calls = 0;
  const runner: PickerCommandRunner = async (command, args, opts) => {
    calls += 1;
    assert.equal(command, "powershell.exe");
    assert.ok(args.includes("-EncodedCommand"));
    if (calls === 1) {
      assert.equal(opts.env.EEVEE_PICKER_TITLE, "Choose Project");
      return { stdout: "C:\\Users\\Dev\\Repo\r\n", stderr: "", code: 0 };
    }
    if (calls === 2) {
      return { stdout: "", stderr: "", code: 2 };
    }
    await new Promise<void>((resolve) => {
      resolveSlow = resolve;
    });
    return { stdout: "C:\\Work", stderr: "", code: 0 };
  };

  const picker = createDirectoryPicker({ platform: "win32", env: {}, runner });
  assert.deepEqual(await picker.pick({ title: "Choose Project" }), {
    path: "C:\\Users\\Dev\\Repo",
    cancelled: false,
  });
  assert.deepEqual(await picker.pick(), { path: null, cancelled: true });

  const first = picker.pick();
  await assert.rejects(
    () => picker.pick(),
    (err: unknown) =>
      err instanceof EngineError && err.code === "picker_busy" && err.status === 409,
  );
  resolveSlow?.();
  assert.deepEqual(await first, { path: "C:\\Work", cancelled: false });
});

test("createDirectoryPicker handles macOS selection and user cancel", async () => {
  let mode: "ok" | "cancel" = "ok";
  const runner: PickerCommandRunner = async (command, args) => {
    assert.equal(command, "osascript");
    assert.equal(args[0], "-e");
    if (mode === "ok") {
      return { stdout: "/Users/dev/project/\n", stderr: "", code: 0 };
    }
    return { stdout: "", stderr: "execution error: User canceled. (-128)", code: 1 };
  };

  const picker = createDirectoryPicker({ platform: "darwin", env: {}, runner });
  assert.deepEqual(await picker.pick(), { path: "/Users/dev/project", cancelled: false });

  mode = "cancel";
  assert.deepEqual(await picker.pick(), { path: null, cancelled: true });
});

test("createDirectoryPicker handles Linux zenity, kdialog fallback, and headless environments", async () => {
  const headless = createDirectoryPicker({
    platform: "linux",
    env: {},
    runner: async () => ({ stdout: "", stderr: "", code: 0 }),
  });
  await assert.rejects(
    () => headless.pick(),
    (err: unknown) =>
      err instanceof EngineError && err.code === "picker_unavailable" && err.status === 501,
  );

  const calls: string[] = [];
  const kdialogPicker = createDirectoryPicker({
    platform: "linux",
    env: { DISPLAY: ":0" },
    runner: async (command) => {
      calls.push(command);
      if (command === "zenity") return { stdout: "", stderr: "", code: null, errorCode: "ENOENT" };
      return { stdout: "/home/dev/app\n", stderr: "", code: 0 };
    },
  });
  assert.deepEqual(await kdialogPicker.pick(), { path: "/home/dev/app", cancelled: false });
  assert.deepEqual(calls, ["zenity", "kdialog"]);
});

test("POST /fs/pick-directory serves native picker over HTTP", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-picker-http-"));
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const engine = await Engine.open({ dataDir: dir, models });
  const picker = createDirectoryPicker({
    platform: "darwin",
    env: {},
    runner: async () => ({ stdout: "/tmp/picked-repo/\n", stderr: "", code: 0 }),
  });
  const server = await startEngineHttpServer(engine, {
    port: 0,
    webDistDir: false,
    directoryPicker: picker,
  });
  try {
    const client = createEeveeClient({ baseUrl: server.url });
    const picked = await client.pickDirectory({ title: "Pick folder" });
    assert.deepEqual(picked, { path: "/tmp/picked-repo", cancelled: false });
  } finally {
    await server.close();
    await engine.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("listDirectories resolves recentWorkspaces parent, expands ~, filters prefixes, and serves GET /fs/directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "eevee-list-dirs-"));
  const homeDir = join(root, "home");
  const projectsDir = join(homeDir, "Projects");
  const eeveeDir = join(projectsDir, "Eevee");
  const elanorDir = join(projectsDir, "Elanor");
  const hiddenDir = join(projectsDir, ".secret");
  const nodeModulesDir = join(projectsDir, "node_modules");

  await mkdir(eeveeDir, { recursive: true });
  await mkdir(elanorDir, { recursive: true });
  await mkdir(hiddenDir, { recursive: true });
  await mkdir(nodeModulesDir, { recursive: true });
  await writeFile(join(projectsDir, "README.md"), "not a directory");

  try {
    const fallbackHome = await listDirectories({ homeDir });
    assert.equal(fallbackHome.resolvedDir, homeDir);
    assert.equal(fallbackHome.exactDirectory, homeDir);
    assert.deepEqual(
      fallbackHome.entries.map((entry) => entry.name),
      ["Projects"],
    );

    const fromRecent = await listDirectories({
      homeDir,
      recentWorkspaces: [eeveeDir],
    });
    assert.equal(fromRecent.resolvedDir, projectsDir);
    assert.equal(fromRecent.parentDir, homeDir);
    assert.equal(fromRecent.exactDirectory, projectsDir);
    assert.deepEqual(
      fromRecent.entries.map((entry) => entry.name),
      ["Eevee", "Elanor"],
    );
    assert.deepEqual(fromRecent.roots, [
      { name: "~", path: homeDir },
      { name: "Projects", path: projectsDir },
    ]);

    const tildeFiltered = await listDirectories({
      homeDir,
      path: "~/Projects/ee",
    });
    assert.equal(tildeFiltered.resolvedDir, projectsDir);
    assert.equal(tildeFiltered.exactDirectory, null);
    assert.deepEqual(tildeFiltered.entries, [{ name: "Eevee", path: eeveeDir }]);

    const dotFiltered = await listDirectories({
      homeDir,
      path: "~/Projects/.sec",
    });
    assert.deepEqual(dotFiltered.entries, [{ name: ".secret", path: hiddenDir }]);

    const dataDir = join(root, "engine-data");
    const faux = fauxProvider({ models: [{ id: "faux-1" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const engine = await Engine.open({ dataDir, models });
    await engine.projects.create({ workspaces: [eeveeDir] });
    const server = await startEngineHttpServer(engine, {
      port: 0,
      webDistDir: false,
    });
    try {
      const client = createEeveeClient({ baseUrl: server.url });
      const overHttp = await client.listDirectories();
      assert.equal(overHttp.resolvedDir, projectsDir);
      assert.deepEqual(
        overHttp.entries.map((entry) => entry.name),
        ["Eevee", "Elanor"],
      );
      assert.equal(overHttp.recent?.[0]?.path, eeveeDir);
      await mkdir(join(eeveeDir, ".git"));
      await writeFile(join(elanorDir, ".git"), "gitdir: /worktrees/elanor\n");
      assert.deepEqual((await client.listDirectories({ path: projectsDir, q: "eve" })).entries, [
        { name: "Eevee", path: eeveeDir, git: true },
      ]);
      assert.ok(
        (await client.listDirectories({ path: projectsDir })).entries.every(({ git }) => git),
      );
      const { path } = await client.createDirectory({ parent: projectsDir, name: "New workspace" });
      assert.equal(path, join(await realpath(projectsDir), "New workspace"));
      assert.equal((await client.listDirectories({ path })).exactDirectory, path);
      await assert.rejects(
        client.createDirectory({ parent: projectsDir, name: "New workspace" }),
        /already has this name/,
      );
      for (const name of [
        "..",
        "../escape",
        "..\\escape",
        "NUL",
        "COM1.txt",
        "folder/child",
        "x.",
        "x:y",
      ]) {
        await assert.rejects(
          client.createDirectory({ parent: projectsDir, name }),
          /valid folder name/,
        );
      }
      for (const parent of [
        "relative",
        join(projectsDir, "missing"),
        join(projectsDir, "README.md"),
      ]) {
        await assert.rejects(client.createDirectory({ parent, name: "nope" }), /parent directory/);
      }
    } finally {
      await server.close();
      await engine.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
