import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { API_PREFIX, ApiErrorSchema, parseWithSchema } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { createRouterWork, ticketMutation, waitFor, withTestEngine } from "./helpers.ts";

test("HTTP close rejection exposes localized-ready structured blockers over JSON and typed client", async () => {
  let running = 0;
  await withTestEngine(
    async ({ client, engine, dir, url }) => {
      const projectId = (await client.createProject({ workspaces: [dir], title: "Blockers" }))
        .project.id;
      using work = await createRouterWork(engine, projectId);
      const created = await work.create({ content: "# Busy\n" });
      const a = await work.send(
        created.id,
        { kind: "start", profile: "Balanced", title: "Runner A" },
        "hold A",
      );
      const b = await work.send(
        created.id,
        { kind: "start", profile: "Balanced", title: "Runner B" },
        "hold B",
      );
      await waitFor(() => running === 2, "both Workers running");

      const current = await client.getTicket(projectId, created.id);
      const raw = await fetch(
        `${url}${API_PREFIX}/projects/${projectId}/tickets/${created.id}/close`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(ticketMutation(current.ticket.revision)),
        },
      );
      assert.equal(raw.status, 409);
      const error = parseWithSchema(ApiErrorSchema, await raw.json());
      assert.equal(error.code, "ticket_busy");
      const ids = (error.blockers ?? []).map((blocker) => blocker.workerId);
      assert.deepEqual(new Set(ids), new Set([a.workerId, b.workerId]));
      for (const blocker of error.blockers ?? []) {
        assert.ok(blocker.title.length > 0);
        assert.ok(blocker.reasons.includes("running"));
        assert.ok(!blocker.reasons.includes("undelivered_result"));
      }

      await assert.rejects(
        client.closeTicket(projectId, created.id, ticketMutation(current.ticket.revision)),
        (err: unknown) => {
          assert.ok(err instanceof EeveeApiError);
          assert.equal(err.error.code, "ticket_busy");
          assert.equal(err.error.blockers?.length, 2);
          return true;
        },
      );

      const deleteOpen = await fetch(
        `${url}${API_PREFIX}/projects/${projectId}/tickets/${created.id}`,
        {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(ticketMutation(current.ticket.revision)),
        },
      );
      assert.equal(deleteOpen.status, 409);
      const deleteProblem = parseWithSchema(ApiErrorSchema, await deleteOpen.json());
      assert.equal(deleteProblem.code, "ticket_busy");
    },
    {
      responseFactory: async (_context, options) => {
        running += 1;
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return fauxAssistantMessage("", { stopReason: "aborted" });
      },
    },
  );
});
