import assert from "node:assert/strict";
import { test } from "node:test";
import { type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { API_PREFIX, TicketId, WorkerId } from "@eevee/protocol";
import {
  apiError,
  createRouterWork,
  lastMessage,
  messageText,
  ticketMutation,
  waitFor,
  withTestEngine,
} from "./helpers.ts";

const ack = () => fauxAssistantMessage("ack");

test("Ticket open/close/delete require revision and requestId and enforce closed-only delete", async () => {
  await withTestEngine(
    async ({ client, engine, dir, url }) => {
      const projectId = (await client.createProject({ workspaces: [dir], title: "Lifecycle" }))
        .project.id;
      using work = await createRouterWork(engine, projectId);
      const created = await work.create({ content: "# Draft\n\nalpha beta\n" });
      const id = created.id;
      const base = `${url}${API_PREFIX}/projects/${projectId}/tickets/${id}`;

      assert.equal("editTicket" in client, false);
      assert.equal("closeTicketCascade" in client, false);
      assert.equal("listTicketEvents" in client, false);
      assert.equal((await fetch(`${base}/edit`, { method: "POST", body: "{}" })).status, 404);
      assert.equal(
        (await fetch(`${base}/close-cascade`, { method: "POST", body: "{}" })).status,
        404,
      );
      assert.equal((await fetch(`${base}/events`)).status, 404);

      for (const init of [
        { method: "POST" },
        { method: "POST", body: "{}" },
        { method: "POST", body: JSON.stringify({ revision: 0, requestId: "ok" }) },
        { method: "POST", body: JSON.stringify({ revision: 1, requestId: "bad id" }) },
        { method: "POST", body: JSON.stringify({ revision: created.revision }) },
      ]) {
        for (const action of ["open", "close"]) {
          const response = await fetch(`${base}/${action}`, {
            ...init,
            headers: { "Content-Type": "application/json" },
          });
          assert.equal(response.status, 400, `${action} ${init.body ?? "<empty>"}`);
          assert.equal(((await response.json()) as { code: string }).code, "invalid_request");
        }
      }
      for (const body of [undefined, "{}", JSON.stringify({ revision: 0, requestId: "x" })]) {
        const response = await fetch(base, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          ...(body !== undefined ? { body } : {}),
        });
        assert.equal(response.status, 400, body ?? "<empty>");
      }

      await assert.rejects(
        client.deleteTicket(projectId, id, ticketMutation(created.revision)),
        apiError(409, "ticket_busy"),
      );
      await assert.rejects(
        client.closeTicket(projectId, id, ticketMutation(created.revision + 5)),
        apiError(409, "revision_conflict"),
      );
      assert.equal((await client.getTicket(projectId, id)).ticket.closedAt, undefined);

      const closeInput = ticketMutation(created.revision, "lifecycle-close-1");
      const closed = await client.closeTicket(projectId, id, closeInput);
      assert.equal(typeof closed.ticket.closedAt, "number");
      assert.equal(closed.ticket.revision, created.revision + 1);
      assert.equal(closed.ticket.contentUpdatedAt, created.contentUpdatedAt);

      const replayedClose = await client.closeTicket(projectId, id, closeInput);
      assert.equal(replayedClose.ticket.closedAt, closed.ticket.closedAt);
      await assert.rejects(
        client.closeTicket(
          projectId,
          id,
          ticketMutation(closed.ticket.revision, "lifecycle-close-1"),
        ),
        apiError(422, "idempotency_mismatch"),
      );

      await assert.rejects(
        client.openTicket(projectId, id, ticketMutation(created.revision, "stale-open")),
        apiError(409, "revision_conflict"),
      );
      const reopened = await client.openTicket(
        projectId,
        id,
        ticketMutation(closed.ticket.revision, "lifecycle-open-1"),
      );
      assert.equal(reopened.ticket.closedAt, undefined);
      assert.ok(reopened.ticket.revision > closed.ticket.revision);
      assert.equal(reopened.ticket.contentUpdatedAt, created.contentUpdatedAt);

      await assert.rejects(
        client.deleteTicket(projectId, id, ticketMutation(reopened.ticket.revision)),
        apiError(409, "ticket_busy"),
      );
      const closedBody = await fetch(`${base}/close`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(ticketMutation(reopened.ticket.revision)),
      });
      assert.equal(closedBody.status, 200);
      const closedAgain = (await closedBody.json()) as { ticket: { revision: number } };

      const deleteInput = ticketMutation(closedAgain.ticket.revision, "lifecycle-delete-1");
      const deleteResponse = await fetch(base, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(deleteInput),
      });
      assert.equal(deleteResponse.status, 200);
      assert.deepEqual(await deleteResponse.json(), { ok: true, id });

      const replayDelete = await fetch(base, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(deleteInput),
      });
      assert.equal(replayDelete.status, 200);
      assert.deepEqual(await replayDelete.json(), { ok: true, id });
      await assert.rejects(client.getTicket(projectId, id), apiError(404, "ticket_not_found"));
    },
    { responseFactory: ack },
  );
});

test("Ticket close seals idle open Workers and user closes notify the Router", async () => {
  const responseFactory: FauxResponseFactory = (context) => {
    const last = lastMessage(context);
    const text = last ? messageText(last) : "";
    return fauxAssistantMessage(text.endsWith("do work") ? "work finished" : "ack");
  };
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const projectId = (await client.createProject({ workspaces: [dir], title: "CloseRules" }))
        .project.id;
      using work = await createRouterWork(engine, projectId);
      const { id } = await work.create({ content: "# Work Ticket\n\nInitial scope\n" });
      const { workerId } = await work.send(
        id,
        { kind: "start", profile: "Balanced", title: "Builder" },
        "do work",
      );
      await waitFor(async () => {
        const { ticket } = await client.getTicket(projectId, id);
        return ticket.workers.find((worker) => worker.id === workerId)?.reply !== undefined;
      }, "Worker replied while staying open");
      const openWorker = (await client.getTicket(projectId, id)).ticket.workers[0];
      assert.equal(openWorker?.closedAt, undefined);
      assert.equal(openWorker?.activity, "idle");

      const other = await work.create({ content: "# Other Ticket\n" });
      await assert.rejects(
        client.closeWorker(projectId, other.id, workerId),
        apiError(404, "ticket_not_found"),
      );
      await assert.rejects(
        client.closeWorker(projectId, id, WorkerId.from(999999)),
        apiError(404, "ticket_not_found"),
      );
      const extra = await work.send(
        id,
        { kind: "start", profile: "Balanced", title: "Closer" },
        "extra work",
      );
      await waitFor(async () => {
        const { ticket } = await client.getTicket(projectId, id);
        return ticket.workers.find((worker) => worker.id === extra.workerId)?.reply !== undefined;
      }, "second Worker replied idle");
      const closedWorker = await client.closeWorker(projectId, id, extra.workerId);
      const closedEntry = closedWorker.ticket.workers.find(
        (worker) => worker.id === extra.workerId,
      );
      assert.equal(typeof closedEntry?.closedAt, "number");
      assert.equal(closedEntry?.activity, "closed");
      assert.equal(
        closedWorker.ticket.workers.find((worker) => worker.id === workerId)?.closedAt,
        undefined,
      );

      const routerHas = async (text: string) =>
        JSON.stringify(
          await client.listAgentEntries(projectId, { kind: "router" }, { limit: 200 }),
        ).includes(text);
      await waitFor(
        () =>
          routerHas(
            `User closed Worker ${extra.workerId} on ${id} from the Board. Do not restart or reopen it unless the user asks.`,
          ),
        "user worker-close notice delivered to Router",
      );

      let closedTicket: Awaited<ReturnType<typeof client.closeTicket>> | undefined;
      await waitFor(async () => {
        try {
          const current = await client.getTicket(projectId, id);
          closedTicket = await client.closeTicket(
            projectId,
            id,
            ticketMutation(current.ticket.revision),
          );
          return true;
        } catch (error) {
          if (error && typeof error === "object" && "status" in error && error.status === 409)
            return false;
          throw error;
        }
      }, "Ticket closes after explicit Worker cleanup");
      assert.ok(closedTicket);
      assert.equal(typeof closedTicket.ticket.closedAt, "number");
      assert.ok(closedTicket.ticket.workers.every((worker) => worker.closedAt !== undefined));
      await waitFor(
        () => routerHas(`User closed Ticket ${id}. Do not reopen it unless the user asks.`),
        "user ticket-close notice delivered to Router",
      );

      const idempotentClose = await client.closeWorker(projectId, id, extra.workerId);
      assert.equal(
        idempotentClose.ticket.workers.find((worker) => worker.id === extra.workerId)?.closedAt,
        closedEntry?.closedAt,
      );

      const reopened = await client.openTicket(
        projectId,
        id,
        ticketMutation(closedTicket.ticket.revision),
      );
      assert.equal(reopened.ticket.closedAt, undefined);
      assert.equal(
        reopened.ticket.workers.find((worker) => worker.id === extra.workerId)?.closedAt !==
          undefined,
        true,
      );
      assert.equal(
        reopened.ticket.workers.find((worker) => worker.id === workerId)?.closedAt !== undefined,
        true,
      );
      const closedAgain = await client.closeTicket(
        projectId,
        id,
        ticketMutation(reopened.ticket.revision),
      );
      assert.deepEqual(
        await client.deleteTicket(projectId, id, ticketMutation(closedAgain.ticket.revision)),
        { ok: true, id },
      );
    },
    { responseFactory },
  );
});

test("closing a running Worker over HTTP sets closedAt before asynchronous run teardown", async () => {
  let entered = false;
  let aborted = false;
  const responseFactory: FauxResponseFactory = async (context, options) => {
    const last = lastMessage(context);
    const text = last ? messageText(last) : "";
    if (text.endsWith("hold running") && options?.signal) {
      entered = true;
      const signal = options.signal;
      if (!signal.aborted) {
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
      } else {
        aborted = true;
      }
      return fauxAssistantMessage("", { stopReason: "aborted" });
    }
    return ack();
  };
  await withTestEngine(
    async ({ client, engine, dir, url }) => {
      const projectId = (await client.createProject({ workspaces: [dir], title: "Abort" })).project
        .id;
      using work = await createRouterWork(engine, projectId);
      const { id } = await work.create({ content: "# Long task\n" });
      const { workerId } = await work.send(
        id,
        { kind: "start", profile: "Balanced", title: "Runner" },
        "hold running",
      );
      await waitFor(() => entered, "Worker run entered");

      const response = await fetch(
        `${url}${API_PREFIX}/projects/${projectId}/tickets/${id}/workers/${workerId}/close`,
        { method: "POST" },
      );
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        ticket: {
          closedAt?: number;
          workers: { id: string; closedAt?: number; activity: string }[];
        };
      };
      const worker = body.ticket.workers.find((item) => item.id === workerId);
      assert.equal(typeof worker?.closedAt, "number");
      assert.equal(worker?.activity, "closed");
      assert.equal(body.ticket.closedAt, undefined);

      await waitFor(async () => {
        try {
          const current = await client.getTicket(projectId, id);
          await client.closeTicket(projectId, id, ticketMutation(current.ticket.revision));
          return true;
        } catch (error) {
          if (error && typeof error === "object" && "status" in error && error.status === 409)
            return false;
          throw error;
        }
      }, "Ticket closes after running Worker teardown");
      await waitFor(() => aborted, "running Worker aborted after close commit");
    },
    { responseFactory },
  );
});

test("Ticket lifecycle routes validate ticketId and missing Ticket ids", async () => {
  await withTestEngine(async ({ url, dir, client }) => {
    const projectId = (await client.createProject({ workspaces: [dir] })).project.id;
    const malformed = await fetch(
      `${url}${API_PREFIX}/projects/${projectId}/tickets/not-a-ticket/close`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(ticketMutation(1)),
      },
    );
    assert.equal(malformed.status, 400);
    const missing = await fetch(
      `${url}${API_PREFIX}/projects/${projectId}/tickets/${TicketId.from(9999)}/open`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(ticketMutation(1)),
      },
    );
    assert.equal(missing.status, 404);
  });
});
