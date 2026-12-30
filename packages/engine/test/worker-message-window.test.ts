import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { API_PREFIX } from "@eevee/protocol";
import {
  apiError,
  createRouterWork,
  lastMessage,
  messageText,
  waitFor,
  withTestEngine,
} from "./helpers.ts";

test("Worker message windows are bounded, strictly queried and scoped to the owning ticket", async () => {
  const body = `${"💡".repeat(200)} private suffix`;
  await withTestEngine(
    async ({ client, engine, dir, url }) => {
      const { id } = (await client.createProject({ workspaces: [dir] })).project;
      using work = await createRouterWork(engine, id);
      const ticket = await work.create({ content: "# Worker messages" });
      const other = await work.create({ content: "# Other" });
      const { workerId } = await work.send(
        ticket.id,
        { kind: "start", profile: "Balanced", title: "Read" },
        "Inspect",
      );
      await waitFor(
        async () => (await client.getWorkerResult(id, ticket.id, workerId)).text === "Done",
        "worker answer",
      );
      const page = await client.getWorkerMessages(id, ticket.id, workerId, { index: 0, limit: 1 });
      assert.equal(page.total, 3);
      assert.equal(page.rows[0]?.preview, "Inspect");
      const summary = await client.getWorkerMessages(id, ticket.id, workerId);
      const report = summary.rows[1];
      assert.ok(report && report.kind === "report");
      assert.ok(!JSON.stringify(summary).includes("private suffix"));
      const detail = await client.getWorkerMessages(id, ticket.id, workerId, {
        entryId: report.entryId,
        limit: 1,
        includeBody: true,
      });
      assert.equal(detail.rows[0]?.body, body);
      assert.deepEqual(await client.getWorkerMessages(id, ticket.id, workerId), summary);
      await assert.rejects(client.getWorkerMessages(id, other.id, workerId), apiError(404));
      for (const query of [
        "index=1&entryId=1",
        "limit=0",
        "limit=42",
        "entryId=0",
        "index=-1",
        "index=1&index=2",
        "foo=1",
        "includeBody=true",
        "includeBody=true&entryId=1&limit=2",
        "includeBody=1",
      ]) {
        const path = `${url}${API_PREFIX}/projects/${id}/tickets/${ticket.id}/workers/${workerId}/messages`;
        assert.equal((await fetch(`${path}?${query}`)).status, 400, query);
      }
    },
    {
      responseFactory: (context) => {
        const last = lastMessage(context);
        if (last?.role === "user" && messageText(last).endsWith("Inspect"))
          return fauxAssistantMessage([fauxToolCall("message_router", { message: body })], {
            stopReason: "toolUse",
          });
        return fauxAssistantMessage("Done");
      },
    },
  );
});
