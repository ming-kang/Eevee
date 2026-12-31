import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { API_PREFIX, type ProjectSummary, routerInputData, type Workspace } from "@eevee/protocol";
import { apiError, withTempDir, withTestEngine } from "./helpers.ts";

function change(project: ProjectSummary, ...roots: Pick<Workspace, "path" | "key">[]) {
  return {
    workspaces: {
      revision: project.workspaceRevision,
      roots: roots.map(({ key, path }) => ({ key, path })),
    },
  };
}

test("workspace identities follow explicit moves across a HOME relocation, not removed or look-alike directories", async () => {
  await withTempDir(async (dir) => {
    const a = join(dir, "a"),
      b = join(dir, "b"),
      moved = join(dir, "moved");
    const home = join(dir, "old-home"),
      next = join(dir, "new-home");
    await Promise.all([mkdir(a), mkdir(b)]);
    await writeFile(join(a, "readme.md"), "Original");
    const config = {
      dir,
      userHomeDir: null,
      responseFactory: () => fauxAssistantMessage("[readme](readme.md)"),
    };
    const { prior, entryId, root, second } = await withTestEngine(
      async ({ client, engine }) => {
        const { project } = await client.createProject({ workspaces: [a, b] });
        const { project: other } = await client.createProject({ workspaces: [a] });
        const [root, second] = project.workspaces;
        assert.ok(root?.key && second?.key);
        assert.deepEqual(
          [root.key, second.key, other.workspaces[0]?.key],
          ["ws-1", "ws-2", "ws-1"],
        );
        await assert.rejects(
          client.updateProject(project.id, change(project, { ...root, key: "ws-3" }, second)),
          apiError(409, "revision_conflict"),
        );
        await assert.rejects(
          client.updateProject(project.id, change(project, root, { ...root, path: b })),
          apiError(400, "invalid_request"),
        );
        const { project: same } = await client.updateProject(
          project.id,
          change(project, root, second),
        );
        assert.equal(same.workspaceRevision, project.workspaceRevision);
        using lease = await engine.acquireProject(project.id);
        await client.sendRouterMessage(project.id, {
          text: "inspect @readme.md",
          annotations: [
            {
              excerpt: "Original",
              source: { kind: "file", workspace: root.key, path: "readme.md" },
            },
          ],
        });
        await lease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
        const { entries } = await client.listAgentEntries(project.id, { kind: "router" });
        const entry = entries.find((e) => e.model?.some((m) => m.role === "assistant"));
        assert.ok(entry);
        const file = entries.flatMap((e) => routerInputData(e)?.files ?? [])[0];
        assert.ok(file?.kind === "workspace" && file.workspace === root.key);
        await writeFile(join(project.workDir, "readme.md"), "Work copy");
        const { project: prior } = await client.updateProject(
          project.id,
          change(project, second, root),
        );
        assert.deepEqual(prior.workspaces, [second, root]);
        await assert.rejects(
          client.updateProject(project.id, change(project, root)),
          apiError(409, "revision_conflict"),
        );
        return { prior, entryId: entry.id, root, second };
      },
      { ...config, dataDir: home },
    );
    await rename(home, next);
    await rename(a, moved);
    await withTestEngine(
      async ({ client, url }) => {
        const { id } = prior;
        assert.deepEqual((await client.getProject(id)).project.workspaces, [second, root]);
        const { project: current } = await client.updateProject(
          id,
          change(prior, second, { ...root, path: moved }),
        );
        const updated = current.workspaces[1];
        assert.ok(updated);
        assert.equal(updated.key, root.key);
        assert.notEqual(updated.binding, root.binding);
        const originQuery = { path: "readme.md", origin: { entryId } };
        const originFile = await client.resolveProjectFile(id, originQuery);
        assert.ok("file" in originFile && originFile.file.workspace === "work");
        assert.equal(
          await (
            await fetch(
              `${url}${API_PREFIX}/projects/${id}/files/raw?workspace=work&relPath=readme.md`,
            )
          ).text(),
          "Work copy",
        );
        const target = { workspace: root.key, path: originQuery.path };
        const externalFile = await client.resolveProjectFile(id, target);
        assert.ok("file" in externalFile && externalFile.file.workspace === root.key);
        await assert.rejects(
          client.resolveProjectFile(id, { path: "readme.md" }),
          apiError(400, "invalid_request"),
        );
        await assert.rejects(
          client.resolveProjectFile(id, { path: "readme.md", origin: { entryId: 999_999 } }),
          apiError(404, "file_not_found"),
        );
        await assert.rejects(
          client.resolveProjectFile(id, { workspace: "ws-999999", path: "readme.md" }),
          apiError(404, "workspace_not_found"),
        );
        assert.equal((await client.listFileThreads(id, target)).exchanges.length, 1);
        const path = join(moved, target.path);
        const expectedMtime = (await stat(path)).mtimeMs;
        const expectedSha256 = hash("sha256", "Original");
        await assert.rejects(
          client.writeWorkspaceFile(id, target, "stale", {
            binding: root.binding,
            expectedMtime,
            expectedSha256,
          }),
          apiError(409, "revision_conflict"),
        );
        assert.equal(await readFile(path, "utf8"), "Original");
        await client.writeWorkspaceFile(id, target, "new", {
          binding: updated.binding,
          expectedMtime,
          expectedSha256,
        });
        assert.equal(await readFile(path, "utf8"), "new");
        const { project: left } = await client.updateProject(id, change(current, second));
        await assert.rejects(
          client.updateProject(id, change(left, second, updated)),
          apiError(409, "revision_conflict"),
        );
        const { project: replaced } = await client.updateProject(id, {
          workspaces: {
            revision: left.workspaceRevision,
            roots: [{ key: second.key, path: b }, { path: moved }],
          },
        });
        const replacement = replaced.workspaces[1];
        assert.ok(replacement);
        assert.equal(replacement.key, "ws-3");
        await assert.rejects(
          client.resolveProjectFile(id, target),
          apiError(404, "workspace_not_found"),
        );
        const stillWork = await client.resolveProjectFile(id, originQuery);
        assert.ok("file" in stillWork && stillWork.file.workspace === "work");
        const replacedFile = await client.resolveProjectFile(id, {
          workspace: replacement.key,
          path: "readme.md",
        });
        assert.ok("file" in replacedFile && replacedFile.file.workspace === replacement.key);
        assert.equal(
          (await client.listFileThreads(id, { path: target.path, workspace: replacement.key }))
            .exchanges.length,
          0,
        );
      },
      { ...config, dataDir: next },
    );
  });
});
