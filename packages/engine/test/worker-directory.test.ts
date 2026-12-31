import assert from "node:assert/strict";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentSystemPrompt,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  API_PREFIX,
  extractContentText,
  formatEeveeRef,
  parseEeveeRef,
  type TicketId,
  type WorkspaceKey,
} from "@eevee/protocol";
import {
  apiError,
  createRouterWork,
  lastMessage,
  messageText,
  waitFor,
  withTestEngine,
} from "./helpers.ts";

test("Worker cwd directory ref drives native relative reads, author links, canonical hints and moves", async () => {
  let ticketId: TicketId;
  let bKey: WorkspaceKey;
  let reportPath = "";
  let workerRead = "";
  let routerSawHint = false;
  const bBytes = Buffer.from("id,mark\nB-origin,7319\n");
  const decoyBytes = Buffer.from("id,mark\nold-path-decoy,0\n");
  const reportText = "# Report\nB CSV reviewed.\n";
  const sourceHref = () => `eevee:${bKey}/data/results.csv#L1`;
  const reportHref = () => formatEeveeRef({ kind: "file", workspace: "work", path: "report.md" });
  const responseFactory = (context: TranscriptContext) => {
    const last = lastMessage(context);
    if (getCurrentSystemPrompt(context.messages).includes("<worker-role>")) {
      if (last?.role !== "toolResult")
        return fauxAssistantMessage([fauxToolCall("read", { path: "results.csv" })], {
          stopReason: "toolUse",
        });
      if (last.toolName === "read") {
        workerRead = messageText(last);
        return fauxAssistantMessage(
          [fauxToolCall("write", { path: reportPath, content: reportText })],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("[source](results.csv#L1) and [report](eevee:work/report.md)");
    }
    const texts = context.messages.map(messageText);
    if (texts.some((text) => text.includes(sourceHref()))) {
      routerSawHint = true;
      return fauxAssistantMessage(
        `Checked [source](${sourceHref()}) and [report](${reportHref()}).`,
      );
    }
    if (context.messages.some((m) => m.role === "toolResult" && m.toolName === "worker"))
      return fauxAssistantMessage("Waiting for the Worker.");
    return fauxAssistantMessage(
      [
        fauxToolCall("worker", {
          action: "start",
          ticketId,
          title: "Inspect B CSV",
          profile: "Balanced",
          prompt: "Read relative results.csv and write the report.",
          cwd: `eevee:${bKey}/data/`,
        }),
      ],
      { stopReason: "toolUse" },
    );
  };

  await withTestEngine(
    async ({ client, engine, dir, url }) => {
      const aDir = join(dir, "a");
      const bDir = join(dir, "b");
      const bMoved = join(dir, "b-moved");
      await mkdir(join(aDir, "data"), { recursive: true });
      await mkdir(join(bDir, "data"), { recursive: true });
      await writeFile(join(aDir, "data", "results.csv"), "id,mark\nA-origin,11\n");
      await writeFile(join(bDir, "data", "results.csv"), bBytes);

      const created = await client.createProject({
        title: "Worker directory",
        workspaces: [aDir, bDir],
      });
      let project = created.project;
      const aRoot = project.workspaces[0];
      const bRoot = project.workspaces[1];
      assert.ok(aRoot && bRoot);
      bKey = bRoot.key;
      reportPath = join(project.workDir, "report.md");

      using work = await createRouterWork(engine, project.id);
      const ticket = await work.create({ content: "# Inspect B CSV\n" });
      ticketId = ticket.id;
      await client.sendRouterMessage(project.id, { text: "Delegate the B CSV review" });
      await waitFor(async () => {
        const current = (await client.getTicket(project.id, ticketId)).ticket;
        return current.workers[0]?.activity === "queued";
      }, "Worker queued through Router worker tool");
      await waitFor(
        async () => (await client.getProjectState(project.id)).router.activity === "idle",
        "Router dispatch turn idle",
      );
      assert.equal(
        (await client.getTicket(project.id, ticketId)).ticket.workers[0]?.cwd,
        `eevee:${bKey}/data/`,
      );

      await rename(bDir, bMoved);
      project = (
        await client.updateProject(project.id, {
          workspaces: {
            revision: project.workspaceRevision,
            roots: [
              { key: bRoot.key, path: bMoved },
              { key: aRoot.key, path: aRoot.path },
            ],
          },
        })
      ).project;
      await mkdir(join(bDir, "data"), { recursive: true });
      await writeFile(join(bDir, "data", "results.csv"), decoyBytes);
      project = (
        await client.updateProject(project.id, {
          workspaces: {
            revision: project.workspaceRevision,
            roots: [
              { key: bRoot.key, path: bMoved },
              { key: aRoot.key, path: aRoot.path },
              { path: bDir },
            ],
          },
        })
      ).project;
      const decoyRoot = project.workspaces[2];
      assert.ok(decoyRoot && decoyRoot.key !== bKey);
      assert.equal(project.workspaces[0]?.key, bKey);

      await client.patchSettings({ maxActiveWorkers: 2 });
      const { id } = project;
      const routerReply = async () => {
        const { entries } = await client.listAgentEntries(id, { kind: "router" });
        return entries.findLast((entry) =>
          entry.model?.some(
            (message) =>
              message.role === "assistant" &&
              extractContentText(message.content).includes("Checked [source]"),
          ),
        );
      };
      await waitFor(async () => (await routerReply()) !== undefined, "Router final linked reply");
      const finalText =
        (await routerReply())?.model?.map((m) => extractContentText(m.content)).join("\n") ?? "";
      assert.ok(finalText.includes(sourceHref()) && finalText.includes(reportHref()));
      assert.equal(routerSawHint, true);
      assert.match(workerRead, /B-origin,7319/);
      assert.doesNotMatch(workerRead, /A-origin|old-path-decoy/);

      const answeredTicket = (await client.getTicket(id, ticketId)).ticket;
      const workerReplyEntry = answeredTicket.workers[0]?.reply?.entryId;
      assert.ok(workerReplyEntry);
      const origin = { entryId: workerReplyEntry };
      const byOrigin = await client.resolveProjectFile(id, { path: "results.csv", origin });
      assert.ok("file" in byOrigin);
      assert.deepEqual([byOrigin.file.workspace, byOrigin.file.path], [bKey, "data/results.csv"]);

      const parsedSource = parseEeveeRef(sourceHref());
      assert.ok(parsedSource?.kind === "file" && parsedSource.workspace);
      assert.deepEqual(parsedSource, {
        kind: "file",
        workspace: bKey,
        path: "data/results.csv",
        start: 1,
      });
      assert.equal(formatEeveeRef(parsedSource), sourceHref());
      const byExplicit = await client.resolveProjectFile(id, {
        workspace: parsedSource.workspace,
        path: parsedSource.path,
      });
      assert.deepEqual(byExplicit, byOrigin);

      const parsedReport = parseEeveeRef(reportHref());
      assert.ok(parsedReport?.kind === "file" && parsedReport.workspace === "work");
      assert.equal(formatEeveeRef(parsedReport), reportHref());
      const reportFile = await client.resolveProjectFile(id, {
        workspace: parsedReport.workspace,
        path: parsedReport.path,
      });
      assert.ok("file" in reportFile && reportFile.file.workspace === "work");

      const rawBytes = async (workspace: string, path: string) => {
        const response = await fetch(
          `${url}${API_PREFIX}/projects/${id}/files/raw?workspace=${encodeURIComponent(workspace)}&relPath=${encodeURIComponent(path)}`,
        );
        assert.equal(response.status, 200);
        return Buffer.from(await response.arrayBuffer());
      };
      assert.deepEqual(await rawBytes(bKey, byOrigin.file.path), bBytes);
      assert.deepEqual(await rawBytes("work", reportFile.file.path), Buffer.from(reportText));
      assert.deepEqual(await rawBytes(decoyRoot.key, "data/results.csv"), decoyBytes);

      project = (
        await client.updateProject(id, {
          workspaces: {
            revision: project.workspaceRevision,
            roots: [
              { key: aRoot.key, path: aRoot.path },
              { key: decoyRoot.key, path: bDir },
              { path: bMoved },
            ],
          },
        })
      ).project;
      const replacement = project.workspaces.at(-1);
      assert.ok(replacement && replacement.key !== bKey);
      await assert.rejects(
        client.resolveProjectFile(id, { workspace: bKey, path: "data/results.csv" }),
        apiError(404, "workspace_not_found"),
      );
      const replacementRaw = await fetch(
        `${url}${API_PREFIX}/projects/${id}/files/raw?workspace=${bKey}&relPath=data%2Fresults.csv`,
      );
      assert.equal(replacementRaw.status, 404);
      await replacementRaw.body?.cancel();
      assert.deepEqual(await rawBytes(replacement.key, "data/results.csv"), bBytes);
    },
    { maxActiveWorkers: 0, userHomeDir: null, responseFactory },
  );
});
