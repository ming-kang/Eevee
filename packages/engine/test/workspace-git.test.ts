import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { EeveeApiError, EeveeClient } from "@eevee/protocol/client";
import { startForegroundEngine } from "../src/server.ts";
import {
  getProjectGitStatus,
  getWorkspaceGitDiff,
  parseGitStatusPorcelain,
  synthesizeUntrackedDiff,
} from "../src/workspace-git.ts";

const execFileAsync = promisify(execFile);

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-git-test-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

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

test("git status and diff HTTP endpoints handle non-git workspaces, changes, and path traversal", async () => {
  await withTempDir(async (dir) => {
    const plainWs = join(dir, "plain");
    const gitWs = join(dir, "repo");
    const outside = join(dir, "outside.txt");
    await mkdir(plainWs, { recursive: true });
    await mkdir(join(gitWs, "src"), { recursive: true });
    await writeFile(join(plainWs, "readme.txt"), "plain workspace\n");
    await writeFile(outside, "secret\n");

    await git(gitWs, "init");
    await writeFile(join(gitWs, "src", "tracked.ts"), "export const v = 1;\n");
    await writeFile(join(gitWs, "src", "deleted.ts"), "export const gone = true;\n");
    await writeFile(join(gitWs, "src", "before-rename.ts"), "export const renamed = 1;\n");
    await git(gitWs, "add", ".");
    await git(gitWs, "commit", "-m", "initial");

    await writeFile(join(gitWs, "src", "tracked.ts"), "export const v = 2;\n");
    await unlink(join(gitWs, "src", "deleted.ts"));
    await git(gitWs, "mv", "src/before-rename.ts", "src/after-rename.ts");
    await writeFile(join(gitWs, "src", "after-rename.ts"), "export const renamed = 2;\n");
    await writeFile(join(gitWs, "src", "untracked.ts"), "export const fresh = 1;\n");
    await writeFile(join(gitWs, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    if (process.platform !== "win32") {
      await symlink(outside, join(gitWs, "escape.txt"));
    }

    const engine = await startForegroundEngine({ dataDir: join(dir, "home"), port: 0 });
    try {
      const client = new EeveeClient({ baseUrl: engine.url });
      const { project } = await client.createProject({ workspaces: [plainWs, gitWs] });

      const status = await client.getProjectGitStatus(project.id);
      assert.equal(status.workspaces.length, 2);
      assert.deepEqual(status.workspaces[0], { workspace: 0, isGitRepo: false, entries: [] });
      assert.equal(status.workspaces[1]?.isGitRepo, true);

      const entries = new Map(status.workspaces[1]?.entries.map((e) => [e.relPath, e]));
      assert.equal(entries.get("src/tracked.ts")?.status, "M");
      assert.equal(entries.get("src/deleted.ts")?.status, "D");
      assert.equal(entries.get("src/after-rename.ts")?.status, "R");
      assert.equal(entries.get("src/after-rename.ts")?.prevRelPath, "src/before-rename.ts");
      assert.equal(entries.get("src/untracked.ts")?.status, "U");
      assert.equal(entries.get("bin.dat")?.status, "U");

      const plainDiff = await client.getWorkspaceGitDiff(project.id, {
        workspace: 0,
        relPath: "readme.txt",
      });
      assert.deepEqual(plainDiff, {
        workspace: 0,
        relPath: "readme.txt",
        diff: "",
        binary: false,
        truncated: false,
      });

      const modifiedDiff = await client.getWorkspaceGitDiff(project.id, {
        workspace: 1,
        relPath: "src/tracked.ts",
      });
      assert.equal(modifiedDiff.status, "M");
      assert.equal(modifiedDiff.binary, false);
      assert.equal(modifiedDiff.truncated, false);
      assert.equal(modifiedDiff.oldContent, "export const v = 1;\n");
      assert.equal(modifiedDiff.newContent, "export const v = 2;\n");
      assert.equal(modifiedDiff.diff, "");

      const deletedDiff = await client.getWorkspaceGitDiff(project.id, {
        workspace: 1,
        relPath: "src/deleted.ts",
      });
      assert.equal(deletedDiff.status, "D");
      assert.equal(deletedDiff.oldContent, "export const gone = true;\n");
      assert.equal(deletedDiff.newContent, null);
      assert.equal(deletedDiff.diff, "");

      const renamedDiff = await client.getWorkspaceGitDiff(project.id, {
        workspace: 1,
        relPath: "src/after-rename.ts",
      });
      assert.equal(renamedDiff.status, "R");
      assert.equal(renamedDiff.prevRelPath, "src/before-rename.ts");
      assert.equal(renamedDiff.oldContent, "export const renamed = 1;\n");
      assert.equal(renamedDiff.newContent, "export const renamed = 2;\n");

      const untrackedDiff = await client.getWorkspaceGitDiff(project.id, {
        workspace: 1,
        relPath: "src/untracked.ts",
      });
      assert.equal(untrackedDiff.status, "U");
      assert.equal(untrackedDiff.binary, false);
      assert.equal(untrackedDiff.oldContent, null);
      assert.equal(untrackedDiff.newContent, "export const fresh = 1;\n");
      assert.equal(untrackedDiff.diff, "");

      const binaryDiff = await client.getWorkspaceGitDiff(project.id, {
        workspace: 1,
        relPath: "bin.dat",
      });
      assert.equal(binaryDiff.status, "U");
      assert.equal(binaryDiff.binary, true);
      assert.equal(binaryDiff.diff, "");
      assert.equal(binaryDiff.oldContent, undefined);
      assert.equal(binaryDiff.newContent, undefined);

      await assert.rejects(
        () => client.getWorkspaceGitDiff(project.id, { workspace: 1, relPath: "../outside.txt" }),
        (err) => err instanceof EeveeApiError && err.status === 400,
      );
      await assert.rejects(
        () => client.getWorkspaceGitDiff(project.id, { workspace: 9, relPath: "src/tracked.ts" }),
        (err) => err instanceof EeveeApiError && err.status === 400,
      );
      if (process.platform !== "win32") {
        await assert.rejects(
          () => client.getWorkspaceGitDiff(project.id, { workspace: 1, relPath: "escape.txt" }),
          (err) => err instanceof EeveeApiError && err.status === 400,
        );
      }
    } finally {
      await engine.close();
    }
  });
});

test("large Git rewrites retain a capped patch without inventing a missing HEAD blob", async () => {
  await withTempDir(async (dir) => {
    await git(dir, "init");
    await writeFile(join(dir, "large.txt"), "a\n".repeat(1_200_000));
    await git(dir, "add", ".");
    await git(dir, "commit", "-m", "initial");

    for (const replacement of ["b\n".repeat(1_200_000), "new!\n"]) {
      await writeFile(join(dir, "large.txt"), replacement);
      const result = await getWorkspaceGitDiff([dir], "0", "large.txt");
      assert.equal(result.status, "M");
      assert.equal(result.truncated, true);
      assert.equal(result.oldContent, undefined);
      assert.equal(result.newContent, undefined);
      assert.match(result.diff, /@@/);
      assert.ok(Buffer.byteLength(result.diff) <= 512 * 1024);
    }
  });
});

test("ordinary file diffs discover the repository once and use literal scoped status", async () => {
  await withTempDir(async (dir) => {
    await git(dir, "init");
    await writeFile(join(dir, "one.txt"), "before\n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-m", "initial");
    await writeFile(join(dir, "one.txt"), "after\n");
    await writeFile(join(dir, "unrelated.txt"), "");
    const trace = join(dir, "trace.jsonl");
    const oldTrace = process.env.GIT_TRACE2_EVENT;
    process.env.GIT_TRACE2_EVENT = trace;
    try {
      const diff = await getWorkspaceGitDiff([dir], "0", "one.txt");
      assert.equal(diff.oldContent, "before\n");
      assert.equal(diff.newContent, "after\n");
      assert.equal(diff.diff, "");
    } finally {
      if (oldTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = oldTrace;
    }
    const args = (await readFile(trace, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
      .filter((item) => item.event === "start")
      .map((item) => item.argv ?? []);
    assert.equal(args.filter((argv) => argv.includes("rev-parse")).length, 1);
    assert.deepEqual(
      args.filter((argv) => argv.includes("status")).map((argv) => argv.at(-1)),
      ["one.txt"],
    );
    assert.deepEqual(
      args.filter((argv) => argv.includes("diff")).map((argv) => argv.includes("--numstat")),
      [true],
    );
  });
});

test("Git keeps mode-only and empty addition metadata", async () => {
  await withTempDir(async (dir) => {
    await git(dir, "init");
    await writeFile(join(dir, "mode.txt"), "unchanged\n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-m", "initial");
    await git(dir, "config", "core.filemode", "false");
    await git(dir, "update-index", "--chmod=+x", "mode.txt");
    const mode = await getWorkspaceGitDiff([dir], "0", "mode.txt");
    assert.match(mode.diff, /old mode 100644\nnew mode 100755/);
    await writeFile(join(dir, "empty.txt"), "");
    await git(dir, "add", "empty.txt");
    const empty = await getWorkspaceGitDiff([dir], "0", "empty.txt");
    assert.match(empty.diff, /new file mode/);
    assert.equal(empty.oldContent, null);
    assert.equal(empty.newContent, "");
    assert.equal(empty.truncated, false);
  });
});

test("untracked previews trim incomplete UTF-8 sequences and ignore patch overhead for full contents", async () => {
  await withTempDir(async (dir) => {
    await git(dir, "init");
    const cap = 512 * 1024;
    for (const scalar of ["é", "界", "💡"]) {
      await writeFile(join(dir, "new.txt"), `${"a\n".repeat(cap / 2 - 1)}x${scalar}\n`);
      const result = await getWorkspaceGitDiff([dir], "0", "new.txt");
      assert.equal(result.binary, false);
      assert.equal(result.truncated, true);
      assert.match(result.diff, /@@/);
    }
    const content = "a\n".repeat(cap / 2);
    await writeFile(join(dir, "new.txt"), content);
    const complete = await getWorkspaceGitDiff([dir], "0", "new.txt");
    assert.equal(complete.newContent, content);
    assert.equal(complete.truncated, false);
    assert.equal(complete.diff, "");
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
    const status = await getProjectGitStatus([workspace]);
    assert.deepEqual(status.workspaces[0]?.entries, [
      { relPath: "after\\name.txt", prevRelPath: "before\\name.txt", status: "R" },
    ]);
    const result = await getWorkspaceGitDiff([workspace], "0", "after\\name.txt");
    assert.equal(result.prevRelPath, "before\\name.txt");
    assert.equal(result.oldContent, "before\n");
    assert.equal(result.newContent, "after\n");
  });
});
