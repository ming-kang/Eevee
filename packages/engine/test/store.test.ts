import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { int, obj } from "@earendil-works/pi-schema";
import { ProjectId, SchemaValidationError } from "@eevee/protocol";
import { EngineStore } from "../src/store.ts";
import { withTempDir } from "./helpers.ts";

test("workspace numbers survive an empty list and restart without leaking across transactions", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "engine.db");
    const first = EngineStore.open(path);
    const { id, workspaceRevision } = first.createProject({ workspaces: [dir, join(dir, "b")] });
    const cleared = first.updateProject(id, {
      workspaces: { revision: workspaceRevision, roots: [] },
    });
    assert.ok(cleared);
    first.close();
    const reopened = EngineStore.open(path);
    try {
      const workspaces = { revision: cleared.workspaceRevision, roots: [{ path: dir }] };
      assert.throws(
        () =>
          reopened.transaction(() => {
            const staged = reopened.updateProject(id, { workspaces });
            assert.equal(staged?.workspaces[0]?.key, "ws-3");
            throw new Error("rollback");
          }),
        /rollback/,
      );
      const added = reopened.updateProject(id, { workspaces });
      assert.equal(added?.workspaces[0]?.key, "ws-3");
      assert.equal(reopened.createProject({ workspaces: [dir] }).workspaces[0]?.key, "ws-1");
    } finally {
      reopened.close();
    }
  });
});

test("EngineStore.transaction commits nested savepoints and rolls back cleanly on error", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    const kvSchema = obj({ v: int() });
    try {
      store.setKv("k1", { v: 1 });
      assert.throws(() => {
        store.transaction(() => {
          store.setKv("k1", { v: 2 });
          store.setKv("k2", { v: 2 });
          assert.deepEqual(store.getKvParsed("k1", kvSchema), { v: 2 });
          throw new Error("boom inside tx");
        });
      }, /boom inside tx/);
      assert.deepEqual(store.getKvParsed("k1", kvSchema), { v: 1 });
      assert.equal(store.getKvParsed("k2", kvSchema), undefined);
      const snapshot = store.getKvParsed("k1", kvSchema);
      assert.ok(snapshot);
      snapshot.v = 9;
      assert.deepEqual(store.getKvParsed("k1", kvSchema), { v: 1 });
      assert.throws(() => store.getKvParsed("k1", obj({ count: int() })), /Invalid stored kv/);

      store.transaction(() => {
        store.setKv("k1", { v: 3 });
        assert.throws(() => {
          store.transaction(() => {
            store.setKv("k1", { v: 4 });
            throw new Error("inner fail");
          });
        }, /inner fail/);
        store.setKv("k2", { v: 3 });
      });
      assert.deepEqual(store.getKvParsed("k1", kvSchema), { v: 3 });
      assert.deepEqual(store.getKvParsed("k2", kvSchema), { v: 3 });
    } finally {
      store.close();
    }
  });
});

test("EngineStore.subscribe reports each changed scope once, after the outermost transaction ends", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    const changes: unknown[] = [];
    const unsubscribe = store.subscribe((change) => changes.push(change));
    try {
      const project = store.createProject({ workspaces: [dir] });
      assert.deepEqual(changes, [{ scope: "project", projectId: project.id }]);
      changes.length = 0;
      store.transaction(() => {
        store.setKv("k1", { v: 1 });
        store.setKv("k2", { v: 2 });
        store.updateProject(project.id, { title: "Renamed" });
        assert.deepEqual(changes, []);
      });
      assert.deepEqual(changes, [{ scope: "global" }, { scope: "project", projectId: project.id }]);
      changes.length = 0;
      assert.throws(() =>
        store.transaction(() => {
          store.setKv("k2", { v: 3 });
          throw new Error("rollback");
        }),
      );
      assert.deepEqual(changes, []);
      store.transaction(() => {
        store.updateProject(project.id, { title: "Committed" });
        assert.throws(() =>
          store.transaction(() => {
            store.setKv("k1", { v: 4 });
            throw new Error("rollback inner");
          }),
        );
      });
      assert.deepEqual(changes, [{ scope: "project", projectId: project.id }]);
      changes.length = 0;
      unsubscribe();
      store.setKv("k1", { v: 3 });
      assert.deepEqual(changes, []);
    } finally {
      store.close();
    }
  });
});

test("project IDs cannot be reassigned, even after deletion and a restart", async (t) => {
  await withTempDir(async (dir) => {
    const file = join(dir, "engine.sqlite");
    const first = ProjectId.parse("p-0000000001");
    const second = ProjectId.parse("p-0000000002");
    const third = ProjectId.parse("p-0000000003");
    const fourth = ProjectId.parse("p-0000000004");
    const candidates = [first, first, second, first, third, first, fourth];
    t.mock.method(ProjectId, "generate", () => candidates.shift() ?? first);
    const input = { workspaces: [dir] };
    const store = EngineStore.open(file);
    try {
      assert.equal(store.createProject(input).id, first);
      assert.equal(store.createProject(input).id, second);
      const deletion = store.markProjectDeleting(first);
      assert.ok(deletion);
      assert.equal(store.createProject(input).id, third);
      assert.ok(store.finishProjectDeletion(deletion));
    } finally {
      store.close();
    }
    const reopened = EngineStore.open(file);
    try {
      assert.equal(reopened.createProject(input).id, fourth);
      const changes: unknown[] = [];
      reopened.subscribe((change) => changes.push(change));
      assert.throws(() => reopened.createProject(input), /unique project ID/);
      assert.deepEqual(changes, []);
      assert.deepEqual(
        reopened.listProjects().map(({ id }) => id),
        [second, third, fourth],
      );
    } finally {
      reopened.close();
    }
  });
});

test("shell revision survives reopening and changes only with effective environment values", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "engine.sqlite");
    const store = EngineStore.open(path);
    const env = { ONE: "first", TWO: "second" };
    const { id } = store.createProject({ workspaces: [dir], env });
    const initial = store.projectEnvironment(id);
    try {
      assert.equal("envRevision" in (store.getProject(id) ?? {}), false);
      store.updateProject(id, { title: "Renamed", env: { TWO: "second", ONE: "first" } });
      store.updateProject(id, { env: { ONE: "first" }, merge: true });
      assert.deepEqual(store.projectEnvironment(id), initial);
      assert.throws(
        () =>
          store.transaction(() => {
            store.updateProject(id, { env: null });
            throw new Error("rollback");
          }),
        /rollback/,
      );
      assert.deepEqual(store.projectEnvironment(id), initial);
    } finally {
      store.close();
    }
    const reopened = EngineStore.open(path);
    try {
      assert.deepEqual(reopened.projectEnvironment(id), initial);
      reopened.updateProject(id, { env: { ONE: "new" }, merge: true });
      const changed = reopened.projectEnvironment(id);
      assert.notEqual(changed.revision, initial.revision);
      assert.deepEqual(changed.values, { ONE: "new", TWO: "second" });
      reopened.updateProject(id, { env: null });
      const cleared = reopened.projectEnvironment(id);
      assert.notEqual(cleared.revision, changed.revision);
      assert.deepEqual(cleared.values, {});
      reopened.updateProject(id, { env });
      assert.notEqual(reopened.projectEnvironment(id).revision, initial.revision);
    } finally {
      reopened.close();
    }
  });
});

test("project settings survive independent updates and reopening", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "engine.sqlite");
    const store = EngineStore.open(path);
    const { id } = store.createProject({
      workspaces: [dir],
      title: "Fresh",
      env: { API_MODE: "local" },
      sharedInstructions: "For both roles",
    });
    try {
      store.setProjectSkillsPolicy(id, { foo: "disabled" });
      store.setProjectMcpServers(id, { srv: { command: "cmd" } });
      store.updateProject(id, {
        tools: { router: { ls: true } },
        env: { NODE_ENV: "test" },
        merge: true,
      });
      store.updateProject(id, {
        tools: { worker: { grep: false } },
        merge: true,
      });
    } finally {
      store.close();
    }
    const reopened = EngineStore.open(path);
    try {
      const project = reopened.getProject(id);
      assert.equal(project?.title, "Fresh");
      assert.deepEqual(project?.env, { API_MODE: "local", NODE_ENV: "test" });
      assert.equal(project?.sharedInstructions, "For both roles");
      assert.deepEqual(project?.tools, { router: { ls: true }, worker: { grep: false } });
      assert.deepEqual(reopened.getProjectSkillsPolicy(id), { foo: "disabled" });
      assert.deepEqual(reopened.getProjectMcpServers(id), { srv: { command: "cmd" } });
    } finally {
      reopened.close();
    }
  });
});

test("EngineStore caches isolate callers, invalidate on writes/rollbacks, expose lightweight queries, and validate domains", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    try {
      assert.throws(() => store.createProject({ workspaces: [""] }), SchemaValidationError);
      assert.throws(() => store.createProject({ workspaces: ["  "] }), SchemaValidationError);
      assert.throws(
        () => store.createProject({ workspaces: [dir], env: { "bad-key": "1" } }),
        SchemaValidationError,
      );
      const p1 = store.createProject({
        workspaces: [dir],
        title: "Alpha",
        tools: { router: { ls: false } },
      });
      assert.throws(() => store.updateProject(p1.id, { title: "   " }), SchemaValidationError);

      const fetched = store.getProject(p1.id);
      assert.ok(fetched);
      const [first] = fetched.workspaces;
      assert.ok(first);
      first.path = "mutated-path";
      assert.equal(store.getProject(p1.id)?.workspaces[0]?.path, dir);
      if (fetched.tools?.router) fetched.tools.router.ls = true;
      assert.equal(store.getProject(p1.id)?.workspaces.length, 1);
      assert.equal(store.getProject(p1.id)?.tools?.router?.ls, false);
      store.listProjects()[0]?.workspaces.push(first);
      assert.equal(store.listProjects()[0]?.workspaces.length, 1);

      assert.throws(() => {
        store.transaction(() => {
          store.updateProject(p1.id, { title: "RolledBackTitle" });
          throw new Error("abort project update");
        });
      }, /abort project update/);
      assert.equal(store.getProject(p1.id)?.title, "Alpha");

      const p2 = store.createProject({ workspaces: [dir], title: "Beta" });
      const ids = () => store.listProjects().map((project) => project.id);
      assert.deepEqual(ids(), [p1.id, p2.id]);
      const mcpInput = { srv: { command: "srv-cmd", args: ["--flag"] } };
      assert.equal(store.setProjectMcpServers(p2.id, mcpInput), true);
      mcpInput.srv.args.push("--mutated");
      assert.deepEqual(store.listProjectMcpEntries(), [
        { id: p1.id, servers: undefined },
        { id: p2.id, servers: { srv: { command: "srv-cmd", args: ["--flag"] } } },
      ]);
      assert.deepEqual(store.getProjectMcpServers(p2.id), {
        srv: { command: "srv-cmd", args: ["--flag"] },
      });

      assert.equal(store.setProjectSkillsPolicy(p1.id, { mySkill: "disabled" }), true);
      assert.equal(store.setProjectSkillsPolicy(p1.id, {}), true);
      assert.deepEqual(store.getProjectSkillsPolicy(p1.id), {});
      assert.equal(store.setProjectSkillsPolicy(p1.id, null), true);
      assert.equal(store.getProjectSkillsPolicy(p1.id), undefined);
      assert.equal(store.setProjectSkillsPolicy(p1.id, { mySkill: "user" }), true);

      assert.throws(() => {
        store.transaction(() => {
          store.setProjectSkillsPolicy(p1.id, { mySkill: "disabled" });
          store.setProjectMcpServers(p2.id, null);
          store.createProject({ workspaces: [dir], title: "Gamma" });
          throw new Error("rollback unified row cache");
        });
      }, /rollback unified row cache/);
      assert.deepEqual(store.getProjectSkillsPolicy(p1.id), { mySkill: "user" });
      assert.deepEqual(
        (store.getProjectMcpServers(p2.id)?.srv as { args?: string[] } | undefined)?.args,
        ["--flag"],
      );
      assert.deepEqual(ids(), [p1.id, p2.id]);

      const deletion = store.markProjectDeleting(p2.id);
      assert.ok(deletion);
      assert.equal(store.finishProjectDeletion(deletion), true);
      assert.equal(store.getProject(p2.id), undefined);
      assert.deepEqual(ids(), [p1.id]);
    } finally {
      store.close();
    }
  });
});

test("project activity persists outside config changes and falls back on unreadable rows", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "engine.sqlite");
    const store = EngineStore.open(file);
    const first = store.createProject({ workspaces: [dir], title: "One" });
    const second = store.createProject({ workspaces: [dir], title: "Two" });
    const changes: unknown[] = [];
    store.subscribe((change) => changes.push(change));
    const busy = {
      projectId: first.id,
      routerActivity: "running" as const,
      runningTicketCount: 2,
      pendingQuestionCount: 1,
    };
    const input = { ...busy };
    assert.equal(store.saveProjectActivity(input), true);
    input.runningTicketCount = 8;
    assert.deepEqual(store.getProjectActivity(first.id), busy);
    assert.equal(store.saveProjectActivity(busy), false);
    const activity = store.getProjectActivity(first.id);
    const [listed] = store.listProjectActivities();
    assert.ok(activity && listed);
    activity.runningTicketCount = 19;
    listed.pendingQuestionCount = 13;
    assert.deepEqual(store.getProjectActivity(first.id), busy);
    assert.deepEqual(changes, []);
    store.close();

    const db = new DatabaseSync(file);
    db.prepare("UPDATE projects SET activity_json = 'nope' WHERE id = ?").run(second.id);
    db.close();

    const reopened = EngineStore.open(file);
    try {
      assert.deepEqual(reopened.listProjectActivities(), [
        busy,
        {
          projectId: second.id,
          routerActivity: "idle",
          runningTicketCount: 0,
          pendingQuestionCount: 0,
        },
      ]);
      reopened.markProjectDeleting(second.id);
      assert.equal(reopened.saveProjectActivity({ ...busy, projectId: second.id }), false);
    } finally {
      reopened.close();
    }
  });
});

test("session initialization is a one-way idempotent flag", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    const project = store.createProject({ workspaces: [dir], title: "Init" });
    try {
      assert.equal(store.sessionInitialized(project.id), false);
      store.markSessionInitialized(project.id);
      assert.equal(store.sessionInitialized(project.id), true);
      store.markSessionInitialized(project.id);
      assert.equal(store.sessionInitialized(project.id), true);
      store.markProjectDeleting(project.id);
      store.markSessionInitialized(project.id);
    } finally {
      store.close();
    }
  });
});
