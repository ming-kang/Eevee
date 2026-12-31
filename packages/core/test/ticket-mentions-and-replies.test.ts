import assert from "node:assert/strict";
import test from "node:test";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { compile } from "@earendil-works/pi-schema";
import { deriveProjectActivitySummary } from "@eevee/core";
import { annotationBlock, ProjectActivitySummarySchema, TicketId, WorkerId } from "@eevee/protocol";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  waitFor,
} from "./project-fixture.ts";

function tool(name: string, args: Parameters<typeof call>[1] = {}) {
  return reply([call(name, args)], { stopReason: "toolUse" });
}

test("silent end_turn after ticket open does not advance lastRouterReplyAt, while visible replies do", async (t) => {
  let ticketId: TicketId;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "toolResult" && text.startsWith("Opened t-")) {
        ticketId = TicketId.parse(/t-\d+/.exec(text)?.[0]);
        return tool("end_turn");
      }
      if (last?.role === "user" && text === "Run internal check silently") {
        return tool("ticket", { action: "open", content: "# Env check\n" });
      }
      if (last?.role === "user" && text === "Report back") {
        return reply(`All set for [Env check](eevee:${ticketId}).`);
      }
      return reply("LaTeX is available.");
    }),
  });
  t.after(() => f.close());

  await f.project.router.send("Run internal check silently");
  await waitFor(
    async () => (await f.project.tickets.list()).length === 1 && (await isProjectQuiet(f.project)),
    "silent ticket creation completes",
  );
  await f.project.settled();
  const afterSilent = deriveProjectActivitySummary(await f.project.snapshot());
  assert.equal(afterSilent.lastRouterReplyAt, undefined);
  assert.equal(compile(ProjectActivitySummarySchema).check(afterSilent), true);

  await f.project.router.send("Report back");
  await waitFor(
    async () =>
      deriveProjectActivitySummary(await f.project.snapshot()).lastRouterReplyAt !== undefined,
    "visible reply updates lastRouterReplyAt",
  );
  const replied = deriveProjectActivitySummary(await f.project.snapshot());
  assert.equal(compile(ProjectActivitySummarySchema).check(replied), true);
  const firstReplyAt = replied.lastRouterReplyAt;
  assert.ok(typeof firstReplyAt === "number" && firstReplyAt > 0);
  assert.ok(replied.lastRouterReply);

  await f.project.router.send("Report back");
  await waitFor(async () => {
    const next = deriveProjectActivitySummary(await f.project.snapshot()).lastRouterReplyAt;
    return typeof next === "number" && next > firstReplyAt;
  }, "subsequent visible reply advances lastRouterReplyAt");
});

test("listTicketMentions indexes Router links and User annotations/references with pagination", async (t) => {
  let firstTicket: TicketId | undefined;
  let secondTicket: TicketId | undefined;
  let firstWorker = WorkerId.from(1);
  let step = 0;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "toolResult" && text.startsWith("Opened t-")) {
        const id = TicketId.parse(/t-\d+/.exec(text)?.[0]);
        if (!firstTicket) {
          firstTicket = id;
          return reply(`Started [Paper check](eevee:${firstTicket}) for your draft.`);
        }
        secondTicket = id;
        return reply(`Tracking [Other work](eevee:${secondTicket}) separately.`);
      }
      if (last?.role === "user" && text.startsWith("[Worker ")) return reply("Noted.");
      if (last?.role === "user" && text.startsWith("[Router]\n<ticket ")) return reply("Done.");
      if (last?.role === "user") {
        step += 1;
        if (step === 1)
          return tool("ticket", {
            action: "open",
            content: "# Paper check\n",
          });
        if (step === 2) return tool("ticket", { action: "open", content: "# Other work\n" });
        if (step === 3) {
          return reply(
            `Updated findings in [Worker reply](eevee:w-1/m-4) and [Paper check](eevee:${firstTicket}).`,
          );
        }
        if (step === 5) return reply(`~~~md\n[Example](eevee:${firstTicket})\n~~~`);
        if (step === 6) return reply(`[Invalid](eevee:${firstTicket}/extra)`);
        if (step === 7) return reply(`[Worker][r]\n\n[r]: eevee:${firstWorker}`);
        return reply("Noted without linking any ticket.");
      }
      return reply("Done.");
    }),
  });
  t.after(() => f.close());

  await f.project.router.send("Check my paper");
  await waitFor(async () => !!firstTicket && (await isProjectQuiet(f.project)), "first ticket");

  await f.project.router.send("Start unrelated work");
  await waitFor(async () => !!secondTicket && (await isProjectQuiet(f.project)), "second ticket");
  assert.ok(firstTicket);
  assert.ok(secondTicket);
  firstWorker = (
    await routerSendTicket(
      f.project,
      firstTicket,
      { kind: "start", profile: "Balanced", title: "Paper" },
      "Check.",
    )
  ).workerId;
  await waitFor(() => isProjectQuiet(f.project), "paper Worker report");

  const annotated = `${annotationBlock([
    {
      source: { kind: "ticket", ticketId: firstTicket, title: "Paper check" },
      excerpt: "Check simulation_v1.csv",
      feedback: "Use simulation_v3.csv instead.",
    },
  ])}\nPlease use v3 data.`;
  await f.project.router.send(annotated);
  await waitFor(() => isProjectQuiet(f.project), "annotated turn settled");

  const withEnvelope = `<ticket id="${firstTicket}" title="Paper check">\nBody\n</ticket>\nContinue this work.`;
  await f.project.router.send(withEnvelope);
  await waitFor(() => isProjectQuiet(f.project), "envelope turn settled");

  const all = await f.project.tickets.mentions(firstTicket, { limit: 10 });
  assert.equal(all.more, false);
  assert.deepEqual(
    all.mentions.map((item) => item.role),
    ["user", "assistant", "user", "assistant"],
  );
  assert.match(all.mentions[0]?.excerpt ?? "", /Continue this work/);
  assert.match(all.mentions[1]?.excerpt ?? "", /Updated findings in Worker reply and Paper check/);
  assert.match(all.mentions[2]?.excerpt ?? "", /Please use v3 data/);
  assert.match(all.mentions[3]?.excerpt ?? "", /Started Paper check/);

  const page1 = await f.project.tickets.mentions(firstTicket, { limit: 2 });
  assert.equal(page1.more, true);
  const page2 = await f.project.tickets.mentions(firstTicket, {
    limit: 2,
    before: page1.nextBefore,
  });
  assert.deepEqual(
    [...page1.mentions, ...page2.mentions].map((item) => item.key),
    all.mentions.map((item) => item.key),
  );

  const other = await f.project.tickets.mentions(secondTicket);
  assert.equal(other.mentions.length, 1);
  assert.equal(other.mentions[0]?.role, "assistant");

  await f.project.router.send(`\`${withEnvelope.split("\n")[0]}\`\n\n~~~\n${withEnvelope}\n~~~`);
  await waitFor(() => isProjectQuiet(f.project), "sample envelopes settled");
  await f.project.router.send(`eevee:${firstTicket}x and [invalid](eevee:${firstTicket}/0)`);
  await waitFor(() => isProjectQuiet(f.project), "malformed links settled");
  assert.deepEqual((await f.project.tickets.mentions(firstTicket)).mentions, all.mentions);

  await f.project.router.send(`[Ticket](eevee:${firstTicket})`);
  await waitFor(() => isProjectQuiet(f.project), "explicit Ticket link settled");
  const updated = await f.project.tickets.mentions(firstTicket);
  assert.deepEqual(
    updated.mentions.slice(0, 2).map((item) => item.role),
    ["assistant", "user"],
  );
  assert.deepEqual(updated.mentions.slice(2), all.mentions);
});
