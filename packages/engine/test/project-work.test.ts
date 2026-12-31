import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { API_PREFIX } from "@eevee/protocol";
import { finishProjectDeletion } from "../src/project-deletion.ts";
import { apiError, withTempDir, withTestEngine } from "./helpers.ts";

test("an untitled project without external workspaces uses work (binding 1) as a fixed file root", async () => {
  await withTempDir(async (dir) => {
    const external = join(dir, "external");
    await mkdir(external);
    await withTestEngine(async ({ client, home, url }) => {
      const { project } = await client.createProject({ workspaces: [] });
      const { id } = project;
      const workDir = join(home, "projects", id, "work");
      assert.equal(project.workDir, workDir);
      assert.deepEqual(project.workspaces, []);
      const detail = (await client.getProject(id)).project;
      assert.equal(detail.workDir, workDir);
      assert.deepEqual(detail.workspaces, []);

      assert.equal(project.title, "Untitled project");
      await writeFile(join(workDir, "note.md"), "first draft");
      const listed = await client.listProjectFiles(id, { workspace: "work" });
      assert.deepEqual(
        listed.files.map((f) => [f.workspace, f.path]),
        [["work", "note.md"]],
      );
      assert.deepEqual(
        (await client.listProjectFileTree(id, { workspace: "work" })).workspaces[0]?.paths,
        ["note.md"],
      );
      const target = { workspace: "work", path: "note.md" } as const;
      const resolved = await client.resolveProjectFile(id, target);
      assert.ok("file" in resolved && resolved.file.workspace === "work");

      const rawUrl = `${url}${API_PREFIX}/projects/${id}/files/raw?workspace=work&relPath=note.md`;
      const preview = await fetch(rawUrl, { headers: { "x-file-snapshot": "1" } });
      assert.equal(preview.status, 200);
      assert.equal(await preview.text(), "first draft");
      const expectedMtime = Number(preview.headers.get("x-file-mtime"));
      const expectedSha256 = preview.headers.get("x-file-sha256") ?? "";
      assert.equal(expectedSha256, hash("sha256", "first draft"));
      await client.writeWorkspaceFile(id, target, "edited", {
        binding: 1,
        expectedMtime,
        expectedSha256,
      });
      assert.equal(await readFile(join(workDir, "note.md"), "utf8"), "edited");
      assert.equal(await (await fetch(rawUrl)).text(), "edited");

      await assert.rejects(
        client.updateProject(id, {
          workspaces: {
            revision: detail.workspaceRevision,
            roots: [{ key: "work", path: external }],
          },
        }),
        apiError(409, "revision_conflict"),
      );
      assert.deepEqual((await client.getProject(id)).project.workspaces, []);
    });
  });
});

test("Router cwd and work contents survive workspace edits, title rename, restart and HOME move", async () => {
  await withTempDir(async (dir) => {
    const external = join(dir, "external");
    const before = join(dir, "before");
    const after = join(dir, "after");
    await mkdir(external);
    const { id, oldWork } = await withTestEngine(
      async ({ client, engine, home }) => {
        let { project } = await client.createProject({ workspaces: [] });
        const workDir = project.workDir;
        assert.equal(workDir, join(home, "projects", project.id, "work"));
        using lease = await engine.acquireProject(project.id);
        const cwd = async () => (await lease.handle.root.agent(BACKGROUND_CONTEXT)).cwd;
        assert.equal(await cwd(), workDir);
        for (const roots of [[{ path: external }], []]) {
          ({ project } = await client.updateProject(project.id, {
            workspaces: { revision: project.workspaceRevision, roots },
          }));
          assert.equal(project.workDir, workDir);
          assert.equal(await cwd(), workDir);
        }
        assert.deepEqual(project.workspaces, []);
        ({ project } = await client.updateProject(project.id, { title: "Renamed" }));
        assert.equal(project.title, "Renamed");
        await writeFile(join(workDir, "kept.txt"), "kept");
        return { id: project.id, oldWork: workDir };
      },
      { dir, dataDir: before, userHomeDir: null },
    );
    await rename(before, after);
    await withTestEngine(
      async ({ client, engine }) => {
        const { project } = await client.getProject(id);
        const workDir = join(after, "projects", id, "work");
        assert.notEqual(workDir, oldWork);
        assert.equal(project.workDir, workDir);
        assert.equal(project.title, "Renamed");
        assert.deepEqual(project.workspaces, []);
        assert.equal(await readFile(join(workDir, "kept.txt"), "utf8"), "kept");
        using lease = await engine.acquireProject(id);
        assert.equal((await lease.handle.root.agent(BACKGROUND_CONTEXT)).cwd, workDir);
      },
      { dir, dataDir: after, userHomeDir: null },
    );
  });
});

test("a late write survives deletion cleanup and its retries", async () => {
  await withTestEngine(async ({ engine }) => {
    const { id, workDir } = await engine.projects.create({ workspaces: [] });
    const deletion = engine.store.markProjectDeleting(id);
    assert.ok(deletion);
    await writeFile(join(workDir, "late.txt"), "late");
    const target = join(engine.layout.trashDir, `${id}-${deletion.deletingAt}`, "work", "late.txt");
    const cleanup = () => finishProjectDeletion(engine.layout, engine.store, deletion);
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(cleanup(), { code: "ENOTEMPTY" });
      assert.equal(await readFile(target, "utf8"), "late");
      assert.equal(engine.store.isDeleting(deletion), true);
    }
    await rm(target);
    await cleanup();
    assert.equal(engine.store.isDeleting(deletion), false);
  });
});

test("non-empty work blocks deletion with 409 and external files survive after clearing it", async () => {
  await withTempDir(async (dir) => {
    const external = join(dir, "external");
    await mkdir(external);
    const externalFile = join(external, "keep.txt");
    await writeFile(externalFile, "external content");
    await withTestEngine(async ({ client }) => {
      const { project } = await client.createProject({ workspaces: [external] });
      const { id, workDir } = project;
      assert.deepEqual(
        project.workspaces.map((root) => root.path),
        [external],
      );
      const userFile = join(workDir, "user.txt");
      await writeFile(userFile, "user content");

      await assert.rejects(client.deleteProject(id), apiError(409, "project_files_present"));
      assert.equal((await client.getProject(id)).project.id, id);
      assert.equal(await readFile(userFile, "utf8"), "user content");
      assert.equal(await readFile(externalFile, "utf8"), "external content");

      await rm(userFile);
      assert.deepEqual(await client.deleteProject(id), { ok: true, id });
      await assert.rejects(client.getProject(id), apiError(404));
      assert.equal(await readFile(externalFile, "utf8"), "external content");
    });
  });
});
