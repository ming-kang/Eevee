import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { API_PREFIX, opensInDefaultApp, type WorkspaceKey } from "@eevee/protocol";
import { nativeOpenCommand, openWorkspacePath } from "../src/native-open.ts";
import { apiError, roots, withTempDir, withTestEngine } from "./helpers.ts";

test("only documents, pictures and recordings open in their default app", () => {
  for (const name of ["报告.docx", "a.PDF", "notes.md", "data.csv", "photo.png", "clip.mp4"])
    assert.equal(opensInDefaultApp(name), true, name);
  for (const name of [
    "run.exe",
    "run.bat",
    "run.js",
    "run.py",
    "run.sh",
    "page.html",
    "logo.svg",
    "book.xlsm",
    "app.desktop",
    "Makefile",
    "report.pdf.lnk",
  ])
    assert.equal(opensInDefaultApp(name), false, name);
});

test("each platform gets its own command, with the path kept in one piece", () => {
  assert.deepEqual(nativeOpenCommand("win32", "reveal", "C:\\my files\\a, b.txt", "D:\\Win"), {
    command: "D:\\Win\\explorer.exe",
    args: ['/select,"C:\\my files\\a, b.txt"'],
  });
  assert.deepEqual(nativeOpenCommand("win32", "open", "C:\\a b.txt").args, ['"C:\\a b.txt"']);
  assert.deepEqual(nativeOpenCommand("darwin", "reveal", "/w/a b.txt").args, ["-R", "/w/a b.txt"]);
  assert.deepEqual(nativeOpenCommand("linux", "reveal", "/w/docs/a.txt").args, ["/w/docs"]);
  assert.deepEqual(nativeOpenCommand("linux", "open", "/w/docs/a.txt").args, ["/w/docs/a.txt"]);
});

test("opening stays inside the workspace and follows links to the real file type", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, "workspace");
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(join(root, "docs", "a.txt"), "a");
    await writeFile(join(root, "run.sh"), "echo");
    await writeFile(join(dir, "outside.txt"), "secret");
    const launched: string[] = [];
    const run = (relPath: string, action: "open" | "reveal", workspace: WorkspaceKey = "ws-1") =>
      openWorkspacePath(roots(root), { workspace, relPath, action }, async ({ args }) => {
        launched.push(args.join(" "));
      });

    await run("docs/a.txt", "open");
    await run("run.sh", "reveal");
    assert.equal(launched.length, 2);
    assert.match(launched[0] ?? "", /a\.txt/);

    await assert.rejects(run("run.sh", "open"), { code: "invalid_request" });
    await assert.rejects(run("docs", "open"), { code: "not_a_file" });
    await assert.rejects(run("../outside.txt", "reveal"), { code: "path_outside_workspace" });
    await assert.rejects(run("gone.txt", "reveal"), { code: "file_not_found" });
    await assert.rejects(run("docs/a.txt", "open", "ws-other"), { code: "workspace_not_found" });
    if (process.platform !== "win32") {
      await symlink(join(root, "run.sh"), join(root, "report.pdf"));
      await assert.rejects(run("report.pdf", "open"), { code: "invalid_request" });
    }
    assert.equal(launched.length, 2);
    await assert.rejects(
      openWorkspacePath(
        roots(root),
        { workspace: "ws-1", relPath: "docs/a.txt", action: "open" },
        () => Promise.reject(new Error("no app")),
      ),
      { code: "native_open_failed" },
    );
  });
});

test("the open endpoint checks its input and refuses other origins", async () => {
  await withTestEngine(async ({ client, dir, url }) => {
    await writeFile(join(dir, "run.sh"), "echo");
    const { id, workspaces } = (await client.createProject({ title: "Open", workspaces: [dir] }))
      .project;
    const [root] = workspaces;
    assert.ok(root);
    const file = { workspace: root.key, path: "run.sh" };
    await assert.rejects(
      client.openWorkspaceFile(id, file, "open"),
      apiError(400, "invalid_request"),
    );
    await assert.rejects(
      client.openWorkspaceFile(id, { ...file, path: "../x" }, "reveal"),
      apiError(400, "path_outside_workspace"),
    );
    const response = await fetch(`${url}${API_PREFIX}/projects/${id}/files/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://evil.example" },
      body: JSON.stringify({ workspace: root.key, relPath: "run.sh", action: "reveal" }),
    });
    assert.equal(response.status, 403);
  });
});
