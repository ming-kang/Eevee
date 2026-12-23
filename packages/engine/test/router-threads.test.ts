import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type FauxResponseFactory, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { ProjectHandle } from "@eevee/core";
import { type Annotation, annotationBlock } from "@eevee/protocol";
import { apiError, withTestEngine } from "./helpers.ts";

async function ask(project: ProjectHandle, ...items: Annotation[]) {
  await project.router.send(annotationBlock(items));
  await project.root.waitForIdle(context);
}

test("a file lists the questions asked beside it with the replies they got", async () => {
  let turn = 0;
  const responseFactory: FauxResponseFactory = () => {
    turn += 1;
    return reply(`Reply ${turn}`);
  };
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const { id } = (await client.createProject({ workspaces: [dir] })).project;
      using lease = await engine.acquireProject(id);
      const project = lease.handle;
      const [workspace = ""] = (await client.listProjects()).projects[0]?.workspaces ?? [];
      const source = { kind: "file", workspace, path: "docs/网络.md", start: 3, end: 3 } as const;
      const question: Annotation = { source, excerpt: "DHCP", feedback: "这是什么？" };
      await ask(project, question);
      await project.router.send("Something else");
      await project.root.waitForIdle(context);

      const threads = async (path: string = source.path, from?: string) =>
        (await client.listFileThreads(id, { path, ...(from && { workspace: from }) })).exchanges;
      const [first, ...rest] = await threads();
      assert.ok(first);
      assert.deepEqual(rest, []);
      assert.equal(first.text, annotationBlock([question]));
      assert.deepEqual(
        first.replies.map(({ text }) => text),
        ["Reply 1"],
      );

      const replyTo = `eevee:m-${first.entryId}`;
      await ask(project, { source: { ...source }, feedback: "举个例子", replyTo });
      const both = await threads(source.path, workspace);
      assert.deepEqual(
        both.map(({ replies }) => replies.map(({ text }) => text)),
        [["Reply 1"], ["Reply 3"]],
      );
      assert.deepEqual(await threads(source.path, `${workspace}-other`), []);
      assert.deepEqual(await threads("网络.md"), []);
      await assert.rejects(client.listFileThreads(id, { path: "" }), apiError(400));
    },
    { responseFactory },
  );
});
