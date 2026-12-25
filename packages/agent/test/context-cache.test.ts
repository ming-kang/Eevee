import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { createBaseExtension, createDiscoveryCache } from "../src/context/base-extension.ts";
import type { ContextDiscovery } from "../src/context/discovery.ts";
import type { PromptContextOptions } from "../src/context/git-worktree.ts";
import { promptInput, sectionByKey, withTempDir } from "./harness.ts";

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

function fakeDiscovery(tag: string): ContextDiscovery {
  return {
    contextFiles: [{ path: `${tag}/AGENTS.md`, content: tag }],
    skills: [
      {
        name: tag,
        description: tag,
        path: `${tag}/SKILL.md`,
        baseDir: tag,
        source: "workspace",
        disableModelInvocation: false,
      },
    ],
    skillDiagnostics: [],
  };
}

test("createDiscoveryCache deduplicates concurrent and sequential calls within TTL", async () => {
  let calls = 0;
  const seen: (PromptContextOptions | undefined)[] = [];
  let clock = 1000;
  const discover = createDiscoveryCache(
    { globalDir: "/global", userHomeDir: null, workspaces: ["/ws"] },
    {
      ttlMs: 5000,
      now: () => clock,
      scan: async (options) => {
        calls += 1;
        seen.push(options);
        return fakeDiscovery(`scan-${calls}`);
      },
    },
  );

  const p1 = discover(undefined);
  const p2 = discover(undefined);
  assert.equal(p1, p2);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, r2);
  clock += 4999;
  const r3 = await discover(undefined);
  assert.equal(r3, r1);
  assert.equal(calls, 1);
  assert.deepEqual(seen, [{ globalDir: "/global", userHomeDir: null, workspaces: ["/ws"] }]);
});

test("createDiscoveryCache isolates keys by workspaces and fallback cwd", async () => {
  const calls: string[] = [];
  let currentWorkspaces: readonly string[] = ["/ws-a"];
  const discover = createDiscoveryCache(
    { workspaces: () => currentWorkspaces },
    {
      scan: async (options) => {
        const tag = (options.workspaces ?? []).join(",");
        calls.push(tag);
        return fakeDiscovery(tag);
      },
    },
  );

  const wa = await discover("/cwd-a");
  assert.equal(wa.contextFiles[0]?.content, "/ws-a");
  assert.equal(await discover("/cwd-b"), wa);
  currentWorkspaces = ["/ws-b"];
  const wb = await discover("/cwd-a");
  assert.equal(wb.contextFiles[0]?.content, "/ws-b");
  assert.deepEqual(calls, ["/ws-a", "/ws-b"]);

  const cwdDiscover = createDiscoveryCache(
    {},
    {
      scan: async (options) => {
        const tag = (options.workspaces ?? []).join(",");
        return fakeDiscovery(tag);
      },
    },
  );
  const fromCwdA = await cwdDiscover("/cwd-a");
  const fromCwdB = await cwdDiscover("/cwd-b");
  assert.equal(fromCwdA.contextFiles[0]?.content, "/cwd-a");
  assert.equal(fromCwdB.contextFiles[0]?.content, "/cwd-b");

  const otherGlobal = createDiscoveryCache(
    { globalDir: "/other-global", userHomeDir: "/other-home" },
    { scan: async () => fakeDiscovery("other") },
  );
  assert.equal((await otherGlobal("/cwd-a")).contextFiles[0]?.content, "other");
});

test("createDiscoveryCache rescans after TTL expiry", async () => {
  let calls = 0;
  let clock = 0;
  const discover = createDiscoveryCache(
    {},
    {
      ttlMs: 1000,
      now: () => clock,
      scan: async () => {
        calls += 1;
        return fakeDiscovery(`v${calls}`);
      },
    },
  );
  const first = await discover("/cwd");
  clock = 999;
  assert.equal(await discover("/cwd"), first);
  clock = 1000;
  const second = await discover("/cwd");
  assert.notEqual(second, first);
  assert.equal(second.contextFiles[0]?.content, "v2");
  assert.equal(calls, 2);
});

test("createDiscoveryCache does not cache rejections and shares in-flight failure", async () => {
  let calls = 0;
  const boom = new Error("temporary io error");
  const discover = createDiscoveryCache(
    {},
    {
      ttlMs: 10_000,
      scan: async () => {
        calls += 1;
        if (calls === 1) throw boom;
        return fakeDiscovery("recovered");
      },
    },
  );

  const p1 = discover("/cwd");
  const p2 = discover("/cwd");
  assert.equal(p1, p2);
  await assert.rejects(p1, boom);
  await assert.rejects(p2, boom);
  assert.equal(calls, 1);

  const recovered = await discover("/cwd");
  assert.equal(recovered.contextFiles[0]?.content, "recovered");
  assert.equal(calls, 2);
});

test("createDiscoveryCache ignores late rejection from a superseded scan", async () => {
  let rejectFirst: ((err: Error) => void) | undefined;
  let calls = 0;
  const discover = createDiscoveryCache(
    {},
    {
      scan: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<ContextDiscovery>((_resolve, reject) => {
            rejectFirst = reject;
          });
        }
        return Promise.resolve(fakeDiscovery(`v${calls}`));
      },
    },
  );

  const first = discover("/ws-a");
  const second = await discover("/ws-b");
  rejectFirst?.(new Error("stale failure"));
  await assert.rejects(first);
  assert.equal(await discover("/ws-b"), second);
  assert.equal(calls, 2);
});

test("createBaseExtension reuses discovery across distinct input objects within TTL", async () => {
  await withTempDir(
    async (dir) => {
      await put(join(dir, "AGENTS.md"), "project rules");
      await put(
        join(dir, ".agents", "skills", "alpha", "SKILL.md"),
        "---\nname: alpha\ndescription: skill a\n---\n",
      );
      const extension = createBaseExtension({ userHomeDir: null, workspaces: [dir] });
      const renderTurn = async (input: ReturnType<typeof promptInput>) => ({
        context: await sectionByKey(extension, "agent-context").render(input, {} as never),
        skills: await sectionByKey(extension, "skills").render(input, {} as never),
      });

      const first = await renderTurn(promptInput(dir, ["read"]));
      assert.ok(first.context?.includes("project rules"));
      assert.ok(first.skills?.includes("<available_skills>"));
      assert.ok(first.skills?.includes("<name>alpha</name>"));

      await put(join(dir, "AGENTS.md"), "updated rules");
      await put(
        join(dir, ".agents", "skills", "late", "SKILL.md"),
        "---\nname: late-skill\ndescription: added mid ttl\n---\n",
      );

      const second = await renderTurn(promptInput(dir, ["read"]));
      assert.equal(second.context, first.context);
      assert.equal(second.skills, first.skills);

      const realNow = Date.now;
      try {
        Date.now = () => realNow() + 11_000;
        const afterTtl = await renderTurn(promptInput(dir, ["read"]));
        assert.ok(afterTtl.context?.includes("updated rules"));
        assert.ok(afterTtl.skills?.includes("<name>late-skill</name>"));

        const fresh = createBaseExtension({ userHomeDir: null, workspaces: [dir] });
        const freshSkills = await sectionByKey(fresh, "skills").render(
          promptInput(dir, ["read"]),
          {} as never,
        );
        assert.equal(afterTtl.skills, freshSkills);
      } finally {
        Date.now = realNow;
      }
    },
    { gitBoundary: true },
  );
});

test("createBaseExtension isolates cache across different input cwd directories", async () => {
  await withTempDir(
    async (dir) => {
      const dirA = join(dir, "ws-a");
      const dirB = join(dir, "ws-b");
      await put(join(dirA, "AGENTS.md"), "rules for A");
      await put(join(dirB, "AGENTS.md"), "rules for B");
      const extension = createBaseExtension({ userHomeDir: null });

      const contextA = await sectionByKey(extension, "agent-context").render(
        promptInput(dirA, ["read"]),
        {} as never,
      );
      const contextB = await sectionByKey(extension, "agent-context").render(
        promptInput(dirB, ["read"]),
        {} as never,
      );
      assert.ok(contextA?.includes("rules for A") && !contextA.includes("rules for B"));
      assert.ok(contextB?.includes("rules for B") && !contextB.includes("rules for A"));
    },
    { gitBoundary: true },
  );
});
