import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId, type Ticket, TicketId } from "@eevee/protocol";
import { commitTicket, TicketPreviews, type TicketTarget } from "./actions.ts";

const projectId = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
const a: TicketTarget = { projectId, ticketId: TicketId.from(1), action: "close" };
const b: TicketTarget = { ...a, ticketId: TicketId.from(2) };

function detail(target: TicketTarget, revision: number) {
  const ticket: Ticket = {
    id: target.ticketId,
    revision,
    content: `# ${target.ticketId}`,
    createdAt: 1,
    contentUpdatedAt: 1,
    updatedAt: 1,
    activeTasks: 0,
    failedTasks: 0,
    workers: [],
  };
  return { ticket };
}

test("late A cannot replace or submit instead of B even when GET ignores cancellation", async () => {
  const previews = new TicketPreviews();
  const first = Promise.withResolvers<{ ticket: Ticket }>();
  const last = Promise.withResolvers<{ ticket: Ticket }>();
  const submitted: unknown[] = [];
  let signal: AbortSignal | undefined;
  const before = previews.prepare(a, (_projectId, _ticketId, abort) => {
    signal = abort;
    return first.promise;
  });
  const after = previews.prepare(b, () => last.promise);
  assert.equal(signal?.aborted, true);
  last.resolve(detail(b, 7));
  const confirmed = await after;
  assert.ok(confirmed);
  first.resolve(detail(a, 3));
  assert.equal(await before, undefined);
  assert.equal(confirmed.ticketId, b.ticketId);
  const wrong = async (): Promise<never> => assert.fail("wrong action");
  await commitTicket(
    {
      openTicket: wrong,
      deleteTicket: wrong,
      closeTicket: async (project, id, input) => {
        submitted.push({ project, id, input });
        return detail(b, 8);
      },
    },
    confirmed,
    new AbortController().signal,
  );
  assert.deepEqual(submitted, [
    { project: projectId, id: b.ticketId, input: { revision: 7, requestId: confirmed.requestId } },
  ]);
});

test("cancellation swallows obsolete failures, while the current GET propagates its cause", async () => {
  const previews = new TicketPreviews();
  const ignored = previews.prepare(a, async () => {
    throw new Error("stale");
  });
  previews.cancel();
  assert.equal(await ignored, undefined);
  await assert.rejects(
    previews.prepare(b, async () => {
      throw new Error("unavailable");
    }),
    /unavailable/,
  );
});
