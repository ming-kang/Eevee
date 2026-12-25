import assert from "node:assert/strict";
import { join } from "node:path";
import { StatementSync } from "node:sqlite";
import { mock, test } from "node:test";
import { int, obj, str } from "@earendil-works/pi-schema";
import { EngineStore } from "../src/store.ts";
import { withTempDir } from "./helpers.ts";

test("outermost rollback emits no change notifications and restores cached reads", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    const schema = obj({ v: int() });
    try {
      const project = store.createProject({ workspaces: [dir], title: "Before" });
      store.setKv("settings", { v: 1 });
      store.getProject(project.id);
      store.getKvParsed("settings", schema);

      const changes: unknown[] = [];
      store.subscribe((change) => changes.push(change));

      assert.throws(
        () =>
          store.transaction(() => {
            store.updateProject(project.id, { title: "Rolled back" });
            store.setKv("settings", { v: 2 });
            assert.equal(store.getProject(project.id)?.title, "Rolled back");
            throw new Error("abort outer");
          }),
        /abort outer/,
      );

      assert.deepEqual(changes, []);
      assert.equal(store.getProject(project.id)?.title, "Before");
      assert.deepEqual(store.getKvParsed("settings", schema), { v: 1 });
    } finally {
      store.close();
    }
  });
});

test("inner rollback restores pending project changes without leaking rolled-back scopes", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    try {
      const p1 = store.createProject({ workspaces: [dir], title: "P1 original" });
      const p2 = store.createProject({ workspaces: [dir], title: "P2 original" });
      const p3 = store.createProject({ workspaces: [dir], title: "P3 original" });
      const transientId: { current?: (typeof p1)["id"] } = {};

      const observed: Array<{
        change: unknown;
        p1Title: string | undefined;
        p2Title: string | undefined;
        p3Title: string | undefined;
        transientTitle: string | undefined;
      }> = [];
      store.subscribe((change) => {
        observed.push({
          change,
          p1Title: store.getProject(p1.id)?.title,
          p2Title: store.getProject(p2.id)?.title,
          p3Title: store.getProject(p3.id)?.title,
          transientTitle: transientId.current
            ? store.getProject(transientId.current)?.title
            : undefined,
        });
      });

      store.transaction(() => {
        store.updateProject(p2.id, { title: "P2 outer" });
        assert.throws(
          () =>
            store.transaction(() => {
              store.updateProject(p1.id, { title: "P1 inner" });
              store.updateProject(p2.id, { title: "P2 inner" });
              transientId.current = store.createProject({
                workspaces: [dir],
                title: "Transient inner",
              }).id;
              throw new Error("abort inner");
            }),
          /abort inner/,
        );
        assert.equal(store.getProject(p1.id)?.title, "P1 original");
        store.updateProject(p3.id, { title: "P3 outer" });
      });

      assert.deepEqual(
        observed.map((entry) => entry.change),
        [
          { scope: "project", projectId: p2.id },
          { scope: "project", projectId: p3.id },
        ],
      );
      for (const entry of observed) {
        assert.equal(entry.p1Title, "P1 original");
        assert.equal(entry.p2Title, "P2 outer");
        assert.equal(entry.p3Title, "P3 outer");
        assert.equal(entry.transientTitle, undefined);
      }
      assert.equal(store.getProject(p2.id)?.title, "P2 outer");
    } finally {
      store.close();
    }
  });
});

test("getKvParsed caches raw JSON values independent of schema instances and schema shape", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    try {
      store.setKv("config", { v: 4, name: "alpha" });
      const makeSchema = () => obj({ v: int(), name: str() });
      const firstSchema = makeSchema();

      const reads = mock.method(StatementSync.prototype, "get");
      try {
        const first = store.getKvParsed("config", firstSchema);
        assert.deepEqual(first, { v: 4, name: "alpha" });
        assert.ok(first);
        first.name = "mutated";

        assert.deepEqual(store.getKvParsed("config", makeSchema()), { v: 4, name: "alpha" });
        assert.throws(
          () => store.getKvParsed("config", obj({ v: str(), name: str() })),
          /Invalid stored kv/,
        );
        assert.deepEqual(store.getKvParsed("config", firstSchema), { v: 4, name: "alpha" });
        assert.equal(reads.mock.callCount(), 1);
      } finally {
        reads.mock.restore();
      }

      store.setKv("config", { v: 5, name: "beta" });
      assert.deepEqual(store.getKvParsed("config", firstSchema), { v: 5, name: "beta" });
      assert.deepEqual(store.getKvParsed("config", makeSchema()), { v: 5, name: "beta" });
    } finally {
      store.close();
    }
  });
});
