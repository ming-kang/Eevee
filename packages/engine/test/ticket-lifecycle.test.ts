import assert from "node:assert/strict";
import { test } from "node:test";
import { type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  API_PREFIX,
  parseWithSchema,
  TicketId,
  TicketResponseSchema,
  WorkerId,
} from "@eevee/protocol";
import {
  apiError,
  createRouterWork,
  lastMessage,
  messageText,
  waitFor,
  withTestEngine,
} from "./helpers.ts";

const ack = () => fauxAssistantMessage("ack");

test("Ticket HTTP lifecycle routes are user read-only for edit, return 404 for removed routes, and delete without a body", async () => {
  await withTestEngine(
    async ({ client, engine, dir, url }) => {
      const projectId = (await client.createProject({ workspaces: [dir], title: "Lifecycle" }))
        .project.id;
      using work = await createRouterWork(engine, projectId);
      const original = "# Draft\n\nalpha beta alpha\n";
      const { id } = await work.create({ content: original });
      const base = `${url}${API_PREFIX}/projects/${projectId}/tickets/${id}`;

      assert.equal("editTicket" in client, false);
      assert.equal("closeTicketCascade" in client, false);
      assert.equal("listTicketEvents" in client, false);

      const edited = await work.edit(id, { oldText: "beta", newText: "gamma" });
      assert.equal(edited.content, "# Draft\n\nalpha gamma alpha\n");
      assert.equal((await client.getTicket(projectId, id)).ticket.content, edited.content);

      for (const input of [{}, { oldText: "gamma", newText: "delta" }]) {
        const response = await fetch(`${base}/edit`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        });
        assert.equal(response.status, 404);
      }
      const cascade = await fetch(`${base}/close-cascade`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stopTasks: true }),
      });
      assert.equal(cascade.status, 404);
      assert.equal((await fetch(`${base}/events`)).status, 404);
      assert.equal((await client.getTicket(projectId, id)).ticket.content, edited.content);

      const closed = await client.closeTicket(projectId, id);
      assert.equal(typeof closed.ticket.closedAt, "number");

      const reopenedViaClient = await client.openTicket(projectId, id);
      assert.equal(reopenedViaClient.ticket.closedAt, undefined);

      const closeBody = await fetch(`${base}/close`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(closeBody.status, 200);
      assert.equal(
        parseWithSchema(TicketResponseSchema, await closeBody.json()).ticket.closedAt !== undefined,
        true,
      );

      const reopenEmpty = await fetch(`${base}/open`, { method: "POST" });
      assert.equal(reopenEmpty.status, 200);
      assert.equal(
        parseWithSchema(TicketResponseSchema, await reopenEmpty.json()).ticket.closedAt,
        undefined,
      );

      for (const legacy of ["stop", "aside"]) {
        const response = await fetch(`${base}/${legacy}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        assert.equal(response.status, 404, legacy);
      }

      const removed = await client.deleteTicket(projectId, id);
      assert.deepEqual(removed, { ok: true, id });
      await assert.rejects(client.getTicket(projectId, id), apiError(404));

      const second = await work.create({ content: "# Second\n" });
      const deleted = await fetch(
        `${url}${API_PREFIX}/projects/${projectId}/tickets/${second.id}`,
        { method: "DELETE" },
      );
      assert.equal(deleted.status, 200);
      assert.deepEqual(await deleted.json(), { ok: true, id: second.id });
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
          closedTicket = await client.closeTicket(projectId, id);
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

      const reopened = await client.openTicket(projectId, id);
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
      await client.closeTicket(projectId, id);
      assert.deepEqual(await client.deleteTicket(projectId, id), { ok: true, id });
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
          await client.closeTicket(projectId, id);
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

test("Ticket close route validates ticketId and missing Ticket ids", async () => {
  await withTestEngine(async ({ url, dir, client }) => {
    const projectId = (await client.createProject({ workspaces: [dir] })).project.id;
    const malformed = await fetch(
      `${url}${API_PREFIX}/projects/${projectId}/tickets/not-a-ticket/close`,
      { method: "POST", body: "{}" },
    );
    assert.equal(malformed.status, 400);
    const missing = await fetch(
      `${url}${API_PREFIX}/projects/${projectId}/tickets/${TicketId.from(9999)}/open`,
      { method: "POST" },
    );
    assert.equal(missing.status, 404);
  });
});
