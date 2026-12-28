import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { API_PREFIX } from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import {
  getProjectGitStatus,
  getWorkspaceGitDiff,
  parseGitNumstat,
  parseGitStatusPorcelain,
  synthesizeUntrackedDiff,
} from "../src/workspace-git.ts";
import { roots, waitFor, withTempDir, withTestEngine } from "./helpers.ts";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<void> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  delete env.GIT_TRACE2_EVENT;
  await execFileAsync("git", args, { cwd, env });
}

test("a deleted file's diff resolves only in the workspace bound to the reply", async () => {
  await withTestEngine(
    async ({ client, dir }) => {
      const app = join(dir, "app");
      const docs = join(dir, "docs");
      const path = "notes.md";
      for (const root of [app, docs]) {
        await mkdir(root);
        await git(root, "init");
        await writeFile(join(root, path), root);
        await writeFile(join(root, "gone.md"), root);
        await git(root, "add", path, "gone.md");
        await git(root, "commit", "-m", "add notes");
        if (root === app) await unlink(join(root, "gone.md"));
      }
      const { project } = await client.createProject({ workspaces: [app, docs] });
      const { id, workspaceRevision } = project;
      const [appRoot, docsRoot] = project.workspaces.map(({ key, path }) => ({ key, path }));
      assert.ok(appRoot && docsRoot);
      await client.sendRouterMessage(id, { text: "Show the change" });
      await waitFor(
        async () => (await client.getProjectState(id)).router.activity === "idle",
        "reply",
      );
      const { entries } = await client.listAgentEntries(id, { kind: "router" });
      const reply = entries.findLast((entry) =>
        entry.model?.some((message) => message.role === "assistant"),
      );
      assert.ok(reply);
      const ref = { path, routerEntryId: reply.id, workspace: "0" };
      await assert.rejects(
        client.resolveProjectFile(id, { path: "gone.md", routerEntryId: reply.id, diff: true }),
        { status: 404 },
      );
      await client.resolveProjectFile(id, ref);
      await unlink(join(app, path));
      const { project: reordered } = await client.updateProject(id, {
        workspaces: { revision: workspaceRevision, roots: [docsRoot, appRoot] },
      });
      const diff = { ...ref, diff: true };
      const found = await client.resolveProjectFile(id, diff);
      assert.ok("file" in found);
      assert.equal(found.file.workspace, appRoot.key);
      await assert.rejects(client.resolveProjectFile(id, ref), { status: 404 });
      const deleted = { ...diff, path: "gone.md" };
      const previous = await client.resolveProjectFile(id, deleted);
      assert.ok("file" in previous);
      assert.equal(previous.file.workspace, appRoot.key);
      await client.updateProject(id, {
        workspaces: { revision: reordered.workspaceRevision, roots: [docsRoot] },
      });
      await assert.rejects(client.resolveProjectFile(id, diff), { status: 404 });
      await assert.rejects(client.resolveProjectFile(id, deleted), { status: 404 });
    },
    {
      responseFactory: () =>
        fauxAssistantMessage(
          "[notes](eevee:file/notes.md?workspace=0&diff) [gone](eevee:file/gone.md?workspace=0&diff) [ambiguous](eevee:file/gone.md?diff)",
        ),
    },
  );
});

test("parseGitStatusPorcelain maps status codes, handles renames, and strips repo prefix", () => {
  const raw = [
    " M src/app.ts",
    "A  src/new file.ts",
    " D src/old.ts",
    "R  src/renamed.ts",
    "src/original.ts",
    "?? src/untracked.md",
    "!! ignored.log",
    "",
  ].join("\0");
  assert.deepEqual(parseGitStatusPorcelain(raw), [
    { relPath: "src/app.ts", status: "M" },
    { relPath: "src/new file.ts", status: "A" },
    { relPath: "src/old.ts", status: "D" },
    { relPath: "src/renamed.ts", prevRelPath: "src/original.ts", status: "R" },
    { relPath: "src/untracked.md", status: "U" },
  ]);
  assert.deepEqual(parseGitStatusPorcelain(raw, "src/"), [
    { relPath: "app.ts", status: "M" },
    { relPath: "new file.ts", status: "A" },
    { relPath: "old.ts", status: "D" },
    { relPath: "renamed.ts", prevRelPath: "original.ts", status: "R" },
    { relPath: "untracked.md", status: "U" },
  ]);
});

test("parseGitNumstat reads counts under a prefix, follows renames and skips binaries", () => {
  const output = [
    "3\t1\tapp/a.ts",
    "-\t-\tapp/logo.png",
    "2\t0\t",
    "app/old.ts",
    "app/new.ts",
    "5\t5\tother/b.ts",
    "",
  ].join("\0");
  assert.deepEqual(
    [...parseGitNumstat(output, "app/")],
    [
      ["a.ts", { additions: 3, deletions: 1 }],
      ["new.ts", { additions: 2, deletions: 0 }],
    ],
  );
});

test("synthesizeUntrackedDiff formats unified diff for text and empty files", () => {
  const result = synthesizeUntrackedDiff("notes/hello.txt", "line 1\r\nline 2\r\n");
  assert.equal(result.truncated, false);
  assert.equal(
    result.diff,
    "--- /dev/null\n+++ b/notes/hello.txt\n@@ -0,0 +1,2 @@\n+line 1\n+line 2\n",
  );
  const empty = synthesizeUntrackedDiff("empty.txt", "");
  assert.equal(empty.truncated, false);
  assert.equal(empty.diff, "--- /dev/null\n+++ b/empty.txt\n");
});

test("git status and diff endpoints handle non-git workspaces, changes, traversal, scoped discovery, mode-only and empty additions, untracked previews, and large rewrites", async () => {
  await withTempDir(async (dir) => {
    const plainWs = join(dir, "plain");
    const gitWs = join(dir, "repo");
    const outside = join(dir, "outside.txt");
    await mkdir(plainWs, { recursive: true });
    await mkdir(join(gitWs, "src"), { recursive: true });
    await writeFile(join(plainWs, "readme.txt"), "plain workspace\n");
    await writeFile(outside, "secret\n");
    await writeFile(join(gitWs, "src", "tracked.ts"), "export const v = 1;\n");
    await writeFile(join(gitWs, "src", "deleted.ts"), "export const gone = true;\n");
    await writeFile(join(gitWs, "src", "before-rename.ts"), "export const renamed = 1;\n");
    await writeFile(join(gitWs, "one.txt"), "before\n");
    await writeFile(join(gitWs, "shot.png"), Buffer.from([0, 1, 2]));
    await writeFile(join(gitWs, "mode.txt"), "unchanged\n");
    await writeFile(join(gitWs, "large.txt"), "a\n".repeat(300_000));
    await git(gitWs, "init");
    await git(gitWs, "add", ".");
    await git(gitWs, "commit", "-m", "initial");

    await writeFile(join(gitWs, "src", "tracked.ts"), "export const v = 2;\n");
    await unlink(join(gitWs, "src", "deleted.ts"));
    await git(gitWs, "mv", "src/before-rename.ts", "src/after-rename.ts");
    await writeFile(join(gitWs, "src", "after-rename.ts"), "export const renamed = 2;\n");
    await writeFile(join(gitWs, "src", "untracked.ts"), "export const fresh = 1;\n");
    await writeFile(join(gitWs, "one.txt"), "after\n");
    await writeFile(join(gitWs, "shot.png"), Buffer.from([0, 9, 9, 9]));
    await writeFile(join(gitWs, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    if (process.platform !== "win32") await symlink(outside, join(gitWs, "escape.txt"));

    await withTestEngine(
      async ({ client, url }) => {
        const { project } = await client.createProject({ workspaces: [plainWs, gitWs] });
        const [plainRoot, gitRoot] = project.workspaces;
        assert.ok(plainRoot && gitRoot);
        const status = await client.getProjectGitStatus(project.id);
        assert.equal(status.workspaces.length, 2);
        assert.deepEqual(status.workspaces[0], {
          workspace: plainRoot.key,
          isGitRepo: false,
          entries: [],
        });
        assert.equal(status.workspaces[1]?.isGitRepo, true);
        const entries = new Map(status.workspaces[1]?.entries.map((e) => [e.relPath, e]));
        assert.equal(entries.get("src/tracked.ts")?.status, "M");
        assert.equal(entries.get("src/deleted.ts")?.status, "D");
        assert.equal(entries.get("src/after-rename.ts")?.status, "R");
        assert.equal(entries.get("src/after-rename.ts")?.prevRelPath, "src/before-rename.ts");
        assert.equal(entries.get("src/untracked.ts")?.status, "U");
        assert.equal(entries.get("bin.dat")?.status, "U");
        const counts = (path: string) => {
          const entry = entries.get(path);
          return [entry?.additions, entry?.deletions];
        };
        assert.deepEqual(counts("src/tracked.ts"), [1, 1]);
        assert.deepEqual(counts("src/deleted.ts"), [0, 1]);
        assert.deepEqual(counts("src/untracked.ts"), [undefined, undefined]);
        assert.equal(entries.get("shot.png")?.status, "M");
        assert.deepEqual(counts("shot.png"), [undefined, undefined]);

        const committed = (path: string) =>
          fetch(
            `${url}${API_PREFIX}/projects/${project.id}/files/raw?${new URLSearchParams({ workspace: gitRoot.key, relPath: path, revision: "HEAD" })}`,
          );
        const image = await committed("shot.png");
        assert.equal(image.headers.get("content-type"), "image/png");
        assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from([0, 1, 2]));
        assert.equal((await committed("missing.png")).status, 404);
        assert.equal((await committed("one.txt")).status, 400);
        assert.equal((await committed("../outside.png")).status, 400);

        const modifiedDiff = await client.getWorkspaceGitDiff(project.id, {
          workspace: gitRoot.key,
          relPath: "src/tracked.ts",
        });
        assert.equal(modifiedDiff.status, "M");
        assert.equal(modifiedDiff.oldContent, "export const v = 1;\n");
        assert.equal(modifiedDiff.newContent, "export const v = 2;\n");
        assert.equal(modifiedDiff.diff, "");

        const renamedDiff = await client.getWorkspaceGitDiff(project.id, {
          workspace: gitRoot.key,
          relPath: "src/after-rename.ts",
        });
        assert.equal(renamedDiff.status, "R");
        assert.equal(renamedDiff.prevRelPath, "src/before-rename.ts");
        assert.equal(renamedDiff.oldContent, "export const renamed = 1;\n");
        assert.equal(renamedDiff.newContent, "export const renamed = 2;\n");

        await assert.rejects(
          () =>
            client.getWorkspaceGitDiff(project.id, {
              workspace: gitRoot.key,
              relPath: "../outside.txt",
            }),
          (err) => isApiError(err, "path_outside_workspace"),
        );
        await assert.rejects(
          () =>
            client.getWorkspaceGitDiff(project.id, {
              workspace: "ws-missing",
              relPath: "src/tracked.ts",
            }),
          (err) => isApiError(err, "workspace_not_found"),
        );
        if (process.platform !== "win32") {
          await assert.rejects(
            () =>
              client.getWorkspaceGitDiff(project.id, {
                workspace: gitRoot.key,
                relPath: "escape.txt",
              }),
            (err) => isApiError(err, "path_outside_workspace"),
          );
        }
      },
      { dir, faux: false },
    );

    const trace = join(dir, "trace.jsonl");
    const oldTrace = process.env.GIT_TRACE2_EVENT;
    process.env.GIT_TRACE2_EVENT = trace;
    try {
      const diff = await getWorkspaceGitDiff(roots(gitWs), "ws-1", "one.txt");
      assert.equal(diff.oldContent, "before\n");
      assert.equal(diff.newContent, "after\n");
      assert.equal(diff.diff, "");
    } finally {
      if (oldTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = oldTrace;
    }
    const traceArgs = (await readFile(trace, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
      .filter((item) => item.event === "start")
      .map((item) => item.argv ?? []);
    assert.equal(traceArgs.filter((argv) => argv.includes("rev-parse")).length, 1);
    assert.deepEqual(
      traceArgs.filter((argv) => argv.includes("status")).map((argv) => argv.at(-1)),
      ["one.txt"],
    );
    assert.deepEqual(
      traceArgs.filter((argv) => argv.includes("diff")).map((argv) => argv.includes("--numstat")),
      [true],
    );

    await git(gitWs, "config", "core.filemode", "false");
    await git(gitWs, "update-index", "--chmod=+x", "mode.txt");
    const mode = await getWorkspaceGitDiff(roots(gitWs), "ws-1", "mode.txt");
    assert.match(mode.diff, /old mode 100644\nnew mode 100755/);
    await writeFile(join(gitWs, "empty.txt"), "");
    await git(gitWs, "add", "empty.txt");
    const empty = await getWorkspaceGitDiff(roots(gitWs), "ws-1", "empty.txt");
    assert.match(empty.diff, /new file mode/);
    assert.equal(empty.oldContent, null);
    assert.equal(empty.newContent, "");
    assert.equal(empty.truncated, false);

    const cap = 512 * 1024;
    for (const scalar of ["é", "💡"]) {
      await writeFile(join(gitWs, "new.txt"), `${"a\n".repeat(cap / 2 - 1)}x${scalar}\n`);
      const result = await getWorkspaceGitDiff(roots(gitWs), "ws-1", "new.txt");
      assert.equal(result.binary, false);
      assert.equal(result.truncated, true);
      assert.match(result.diff, /@@/);
    }
    const content = "a\n".repeat(cap / 2);
    await writeFile(join(gitWs, "new.txt"), content);
    const complete = await getWorkspaceGitDiff(roots(gitWs), "ws-1", "new.txt");
    assert.equal(complete.newContent, content);
    assert.equal(complete.truncated, false);
    assert.equal(complete.diff, "");

    await writeFile(join(gitWs, "large.txt"), "b\n".repeat(300_000));
    const large = await getWorkspaceGitDiff(roots(gitWs), "ws-1", "large.txt");
    assert.equal(large.status, "M");
    assert.equal(large.truncated, true);
    assert.equal(large.oldContent, undefined);
    assert.equal(large.newContent, undefined);
    assert.match(large.diff, /@@/);
    assert.ok(Buffer.byteLength(large.diff) <= 512 * 1024);

    const direct = await getProjectGitStatus(roots(gitWs));
    assert.ok(direct.workspaces[0]?.entries.some((e) => e.relPath === "large.txt"));
  });
});

test("a diff leaves out line endings Git ignores and keeps the ones it counts", async () => {
  await withTempDir(async (dir) => {
    await git(dir, "init", "-q");
    await git(dir, "config", "core.autocrlf", "false");
    await writeFile(join(dir, "edited.txt"), "one\ntwo\nthree\n");
    await writeFile(join(dir, "same.txt"), "one\ntwo\n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", "init");
    await writeFile(join(dir, "edited.txt"), "one\r\nTWO\r\nthree\r\n");
    await writeFile(join(dir, "same.txt"), "one\r\ntwo\r\n");

    const counted = await getWorkspaceGitDiff(roots(dir), "ws-1", "edited.txt");
    assert.equal(counted.oldContent, "one\ntwo\nthree\n");
    assert.equal(counted.newContent, "one\r\nTWO\r\nthree\r\n");

    await git(dir, "config", "core.autocrlf", "true");
    const ignored = await getWorkspaceGitDiff(roots(dir), "ws-1", "edited.txt");
    assert.equal(ignored.oldContent, "one\ntwo\nthree\n");
    assert.equal(ignored.newContent, "one\nTWO\nthree\n");
    const same = await getWorkspaceGitDiff(roots(dir), "ws-1", "same.txt");
    assert.equal(same.oldContent, undefined);
    assert.equal(same.newContent, undefined);
    assert.equal(same.diff, "");
  });
});

test("Git preserves literal POSIX backslashes through rename and nested workspace lookup", {
  skip: process.platform === "win32",
}, async () => {
  await withTempDir(async (dir) => {
    const workspace = join(dir, "root\\with-space ");
    await mkdir(workspace);
    await git(dir, "init");
    await writeFile(join(workspace, "before\\name.txt"), "before\n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-m", "initial");
    await git(workspace, "mv", "before\\name.txt", "after\\name.txt");
    await writeFile(join(workspace, "after\\name.txt"), "after\n");
    const status = await getProjectGitStatus(roots(workspace));
    assert.deepEqual(
      status.workspaces[0]?.entries.map(({ relPath, prevRelPath, status }) => [
        relPath,
        prevRelPath,
        status,
      ]),
      [["after\\name.txt", "before\\name.txt", "R"]],
    );
    const result = await getWorkspaceGitDiff(roots(workspace), "ws-1", "after\\name.txt");
    assert.equal(result.prevRelPath, "before\\name.txt");
    assert.equal(result.oldContent, "before\n");
    assert.equal(result.newContent, "after\n");
  });
});

test("a cancelled git status request doesn't empty another one for the same folder", async () => {
  await withTempDir(async (dir) => {
    await git(dir, "init");
    await writeFile(join(dir, "new.txt"), "new\n");
    const leaving = new AbortController();
    const abandoned = getProjectGitStatus(roots(dir), leaving.signal);
    const wanted = getProjectGitStatus(roots(dir));
    leaving.abort();
    await abandoned;
    assert.deepEqual((await wanted).workspaces[0]?.entries, [{ relPath: "new.txt", status: "U" }]);
  });
});
