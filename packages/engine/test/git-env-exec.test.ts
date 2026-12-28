import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mock, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { ExecutionError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { getProjectGitStatus, readCommittedFile } from "../src/workspace-git.ts";
import { roots, withTempDir } from "./helpers.ts";

const execFileAsync = promisify(execFile);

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

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test("readCommittedFile reads lossless binary bytes via spill and removes spill files", async () => {
  await withTempDir(async (dir) => {
    const bytes = Buffer.alloc(4096);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 37 + 0x80) % 256;
    Buffer.from([0xff, 0xfe, 0x80, 0x00, 0xc3, 0x28, 0xa0, 0xa1]).copy(bytes);
    await writeFile(join(dir, "raw.bin"), bytes);
    const oversize = Buffer.alloc(16 * 1024 * 1024 + 64, 0x41);
    await writeFile(join(dir, "oversize.bin"), oversize);
    await git(dir, "init", "-q");
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", "initial");

    const originalExec = NodeExecutionEnv.prototype.exec;
    const spillPaths: string[] = [];
    const execMock = mock.method(
      NodeExecutionEnv.prototype,
      "exec",
      async function (
        this: NodeExecutionEnv,
        command: Parameters<NodeExecutionEnv["exec"]>[0],
        options: Parameters<NodeExecutionEnv["exec"]>[1],
        context: Parameters<NodeExecutionEnv["exec"]>[2],
      ) {
        assert.ok(Array.isArray(command));
        assert.equal(command[0], "git");
        assert.equal(options?.timeout, 5);
        assert.equal(options?.env?.GIT_OPTIONAL_LOCKS, "0");
        const res = await originalExec.call(this, command, options, context);
        const spillPath = res.ok ? res.value.spillPath : res.error.spillPath;
        if (spillPath !== undefined) spillPaths.push(spillPath);
        return res;
      },
    );
    try {
      const loaded = await readCommittedFile(dir, "raw.bin");
      assert.equal(Buffer.compare(loaded, bytes), 0);
      await assert.rejects(
        () => readCommittedFile(dir, "oversize.bin"),
        (error: unknown) => (error as { code?: string }).code === "file_not_found",
      );
      assert.ok(spillPaths.length >= 1);
      for (const spillPath of spillPaths) {
        assert.equal(await pathExists(spillPath), false, `spill file left behind: ${spillPath}`);
      }
    } finally {
      execMock.mock.restore();
    }
  });
});

test("external abort cancels env.exec context and cleans aborted spill files", async () => {
  await withTempDir(async (dir) => {
    const spillPaths: string[] = [];
    let execCount = 0;
    const execMock = mock.method(
      NodeExecutionEnv.prototype,
      "exec",
      async (
        _command: Parameters<NodeExecutionEnv["exec"]>[0],
        options: Parameters<NodeExecutionEnv["exec"]>[1],
        context: Parameters<NodeExecutionEnv["exec"]>[2],
      ) => {
        execCount += 1;
        assert.equal(options?.timeout, 5);
        assert.equal(options?.env?.GIT_OPTIONAL_LOCKS, "0");
        const spillPath = join(dir, `aborted-spill-${spillPaths.length}.log`);
        await writeFile(spillPath, "partial");
        spillPaths.push(spillPath);
        return new Promise((resolve) => {
          const finish = () => {
            const error = new ExecutionError("aborted", "aborted");
            error.spillPath = spillPath;
            resolve({ ok: false as const, error });
          };
          const signal = context.abortSignal;
          if (signal?.aborted) finish();
          else signal?.addEventListener("abort", finish, { once: true });
        });
      },
    );
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("client gone")), 30).unref();
      const status = await getProjectGitStatus(roots(dir), controller.signal);
      assert.equal(status.workspaces.length, 1);
      assert.ok(execCount >= 1);
      for (const spillPath of spillPaths) {
        assert.equal(await pathExists(spillPath), false, `aborted spill left behind: ${spillPath}`);
      }

      const callsBeforePreAborted = execCount;
      const preAborted = new AbortController();
      preAborted.abort(new Error("already gone"));
      const skipped = await getProjectGitStatus(roots(dir), preAborted.signal);
      assert.equal(skipped.workspaces[0]?.isGitRepo, false);
      assert.equal(execCount, callsBeforePreAborted);
    } finally {
      execMock.mock.restore();
    }
    await delay(10);
  });
});
