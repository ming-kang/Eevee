import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { EntryId } from "@earendil-works/pi-durable";
import { estimateTokens, isCompactionEntry, type TicketId, type WorkerId } from "@eevee/protocol";
import { activateInput, formatTicketBrief, submitInput } from "../src/agent-input.ts";
import { AgentScheduleDoc, TicketDoc } from "../src/docs.ts";
import { readStoredTicket } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  compactTicketWorker,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

type TestProject = Awaited<ReturnType<typeof openTestProject>>["project"];

async function replaceBody(
  project: TestProject,
  ticketId: TicketId,
  oldText: string,
  newText: string,
) {
  const current = await readStoredTicket(project.harness, ticketId, BACKGROUND_CONTEXT);
  return project.router.work.edit(
    ticketId,
    { revision: current.revision, edits: [{ oldText, newText }] },
    BACKGROUND_CONTEXT,
  );
}

function makeLongTicketContent(): string {
  const sections = Array.from({ length: 45 }, (_, i) => {
    const n = i + 1;
    return `## Section ${n} ${n === 1 ? "Architecture" : `Topic${n}`}\n\nParagraph ${n} ${"detail sentence. ".repeat(40)}`;
  });
  const longLine = `LONG-START-${"ab猫🚀".repeat(24_000)}-LONG-END`;
  return [
    "# Long Spec",
    "",
    "Lead conclusion: ship the bridge with safe defaults.",
    "",
    ...sections,
    "",
    "## Single line appendix",
    longLine,
    "",
    "## Final rules",
    "TAIL-SECRET-MARKER never deploy on Friday.",
  ].join("\n");
}

test("long formatTicketBrief gives lead, outline, omitted range and revision-pinned continuation", () => {
  const content = makeLongTicketContent();
  const brief = formatTicketBrief({ id: "t-1" as TicketId, content, revision: 7 });
  assert.ok(estimateTokens(brief) <= 4096, `brief tokens ${estimateTokens(brief)}`);
  assert.ok(brief.startsWith('<ticket id="t-1" title="Long Spec">'));
  assert.ok(brief.includes("Lead conclusion: ship the bridge with safe defaults."));
  assert.match(brief, /L\d+ ## Section 2 /);
  assert.match(brief, /lines \d+-\d+ of \d+/i);
  assert.match(brief, /First incomplete line: eevee:t-1\?revision=7&offset=\d+/);
  assert.ok(!brief.includes("TAIL-SECRET-MARKER"));
  assert.ok(!brief.includes("LONG-END"));
});

test("Worker activation and compaction read current long Ticket while keeping assignment and corrections", async (t) => {
  const f = await openTestProject({
    project: { settings: { compaction: { keepRecentTokens: 12, backgroundTokens: 0 } } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("<compaction-request>")) return reply("Summary without details.");
      if (text.endsWith("Initial scope")) return reply("Initial scope acknowledged. ".repeat(5));
      if (text.endsWith("Correction: read only")) return reply("Correction applied. ".repeat(5));
      return reply("Noted.");
    }),
  });
  t.after(() => f.close());
  const { project } = f;
  const original = makeLongTicketContent();
  const ticket = await routerCreateTicket(project, { content: original });
  const { workerId } = await routerSendTicket(
    project,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "Long reader" },
    "Only edit src/core.ts; never touch package.json. Initial scope",
  );
  await waitFor(
    async () => (await project.tickets.get(ticket.id)).workers[0]?.activity === "idle",
    "initial assignment finished",
  );

  const conv = await project.harness.conversation(
    workerConversationId(workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(conv);
  const firstEntries = await conv.entries(
    { order: "ascending" },
    50,
    undefined,
    BACKGROUND_CONTEXT,
  );
  const initialText = firstEntries.items
    .map((entry) => entry.model?.map(messageText).join("") ?? "")
    .join("\n");
  assert.match(initialText, /eevee:t-1\?revision=\d+&offset=\d+/);
  assert.ok(initialText.includes("Lead conclusion: ship the bridge with safe defaults."));
  assert.ok(!initialText.includes("TAIL-SECRET-MARKER"));
  assert.ok(initialText.includes("Only edit src/core.ts; never touch package.json."));

  await replaceBody(
    project,
    ticket.id,
    "Lead conclusion: ship the bridge with safe defaults.",
    "Lead conclusion v2: hold the release and audit migrations.",
  );
  const updatedRevision = (await readStoredTicket(project.harness, ticket.id, BACKGROUND_CONTEXT))
    .revision;
  assert.equal(updatedRevision, ticket.revision + 1);
  await routerSendTicket(
    project,
    ticket.id,
    { kind: "send", workerId },
    "Correction: read only, never edit files.",
  );
  await waitFor(() => isProjectQuiet(project), "correction processed");
  for (let i = 1; i <= 3; i++) {
    await routerSendTicket(
      project,
      ticket.id,
      { kind: "send", workerId },
      `Filler ${i}: ${"background ".repeat(450)}`,
    );
    await waitFor(() => isProjectQuiet(project), `filler ${i} processed`);
  }
  assert.equal(await compactTicketWorker(project, workerId), true);

  const items = await conv.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT);
  const checkpoint = items.items.findLast(isCompactionEntry);
  const summary = checkpoint?.model?.map(messageText).join("") ?? "";
  assert.ok(summary.includes("Lead conclusion v2: hold the release and audit migrations."));
  assert.ok(!summary.includes("Lead conclusion: ship the bridge"));
  assert.match(summary, new RegExp(`eevee:t-1\\?revision=${updatedRevision}&offset=\\d+`));
  const assignment = summary.match(/<assignment>\n([\s\S]*?)\n<\/assignment>/)?.[1];
  assert.ok(assignment);
  assert.ok(assignment.includes("Only edit src/core.ts; never touch package.json."));
  assert.ok(!assignment.includes("<ticket"));
  assert.ok(summary.includes("Correction: read only, never edit files."));
});

test("Ticket read pages exact long lines with charOffset and rejects stale revision splicing", async (t) => {
  let cmScript = "";
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last && messageText(last);
      if (last?.role === "user" && text?.includes("CM-TICKET-SCRIPT")) {
        return reply(call("codemode", { code: cmScript }), { stopReason: "toolUse" });
      }
      if (last?.role === "toolResult" && last.toolName === "codemode") return reply("CM done.");
      if (last?.role === "user" && text?.includes("PAGE-READ ")) {
        const args = JSON.parse(text.slice(text.indexOf("PAGE-READ ") + 10)) as Record<
          string,
          unknown
        >[];
        return reply(
          args.map((arg) => call("open", arg as Parameters<typeof call>[1])),
          {
            stopReason: "toolUse",
          },
        );
      }
      return reply("Read finished.");
    }, 100),
  });
  t.after(() => f.close());
  const { project } = f;

  const runReads = async (
    calls: Record<string, unknown>[],
    scope?: { ticketId: TicketId; workerId: WorkerId },
  ) => {
    await waitFor(() => isProjectQuiet(project), "quiet before read");
    const convId = scope ? workerConversationId(scope.workerId) : project.root.id;
    const after = await project.harness.commit(
      async (tx) => (await tx.latestEntryId(convId)) ?? 0,
      BACKGROUND_CONTEXT,
    );
    const prompt = `PAGE-READ ${JSON.stringify(calls)}`;
    if (scope)
      await routerSendTicket(
        project,
        scope.ticketId,
        { kind: "send", workerId: scope.workerId },
        prompt,
      );
    else await project.router.send(prompt);
    const readEntries = async () => {
      const page = await project.harness.commit(
        async (tx) =>
          (
            await tx.scanEntries(
              { conversationId: convId, minEntryId: (after + 1) as EntryId, order: "ascending" },
              200,
            )
          ).items,
        BACKGROUND_CONTEXT,
      );
      return page.filter((entry) => entry.id > after);
    };
    await waitFor(async () => {
      const entries = await readEntries();
      const results = entries
        .flatMap((entry) => entry.model ?? [])
        .filter((m) => m.role === "toolResult");
      return results.length >= calls.length;
    }, "read tool results");
    await waitFor(() => isProjectQuiet(project), "quiet after read");
    const entries = await readEntries();
    const results: { isError: boolean; first: string; full: string }[] = [];
    for (const entry of entries) {
      for (const m of entry.model ?? []) {
        if (m.role !== "toolResult") continue;
        const parts = Array.isArray(m.content)
          ? m.content.filter((p) => p.type === "text").map((p) => p.text)
          : [];
        results.push({
          isError: m.isError ?? false,
          first: parts[0] ?? "",
          full: parts.join("\n"),
        });
      }
    }
    return results.slice(0, calls.length);
  };

  const longLine = `BEGIN-${"x".repeat(40_000)}猫🚀中${"y".repeat(40_000)}-MIDDLE-${"z".repeat(60_000)}-END`;
  const content = [
    "# Paged",
    "",
    ...Array.from({ length: 1200 }, (_, i) => `line ${i + 3} ${"body ".repeat(20)}`),
    "## More details",
    longLine,
    "last line",
  ].join("\n");
  const started = await startTicket(project, {
    title: "Paged",
    content,
    prompt: "Stand by for read checks.",
  });
  await waitFor(() => isProjectQuiet(project), "worker ready");
  const scope = { ticketId: started.id, workerId: started.workerId };

  const trailer = /\n\[Continue Ticket: open\(\{ ref: "([^"]+)" \}\)\]$/;
  const [initial] = await runReads([{ ref: `eevee:${started.id}` }], scope);
  assert.equal(initial?.isError, false);
  assert.ok(initial && content.startsWith(initial.first.replace(trailer, "")));
  assert.ok(initial.first.replace(trailer, "").length > 20_000);
  assert.match(initial.first, trailer);
  const initialRevision = (await readStoredTicket(project.harness, started.id, BACKGROUND_CONTEXT))
    .revision;

  const brief = formatTicketBrief({ id: started.id, content, revision: initialRevision });
  const continuation = /First incomplete line: (eevee:t-1\?revision=\d+&offset=(\d+))/.exec(brief);
  const heading = /L(\d+) ## More details/.exec(brief);
  assert.ok(continuation?.[1] && heading?.[1]);
  const [continued, outlined] = await runReads(
    [
      { ref: continuation[1], limit: 1 },
      { ref: `eevee:${started.id}`, offset: Number(heading[1]), limit: 1 },
    ],
    scope,
  );
  assert.equal(continued?.first.split("\n")[0], content.split("\n")[Number(continuation[2]) - 1]);
  assert.equal(outlined?.first.split("\n")[0], "## More details");

  const longLineNumber = content.split("\n").indexOf(longLine) + 1;
  let nextPath: string | undefined =
    `eevee:${started.id}?revision=${initialRevision}&offset=${longLineNumber}`;
  let assembled = "";
  let pages = 0;
  while (nextPath && pages < 10) {
    pages++;
    const path: string = nextPath;
    const [page] = await runReads([{ ref: path }], scope);
    assert.equal(page?.isError, false, `${path} failed: ${page?.full}`);
    assert.ok(page?.first.isWellFormed());
    assembled += page.first.replace(trailer, "");
    const nextHref = trailer.exec(page.first)?.[1];
    nextPath = nextHref?.includes("charOffset=") ? nextHref : undefined;
  }
  assert.ok(pages >= 3, `expected several long-line pages, got ${pages}`);
  assert.equal(assembled, longLine);

  const [beforeEdit] = await runReads(
    [{ ref: `eevee:${started.id}?revision=${initialRevision}&offset=${longLineNumber + 1}` }],
    scope,
  );
  assert.ok(beforeEdit?.first.startsWith("last line"));

  const edited = await replaceBody(project, started.id, "last line", "last line CHANGED");
  assert.ok(edited.revision > initialRevision);
  const [stale] = await runReads(
    [{ ref: `eevee:${started.id}?revision=${initialRevision}&offset=${longLineNumber + 1}` }],
    scope,
  );
  assert.equal(stale?.isError, true);
  assert.match(stale?.full ?? "", /revision/i);
  assert.match(stale?.full ?? "", /re-read/i);

  const [fresh] = await runReads(
    [{ ref: `eevee:${started.id}`, offset: longLineNumber + 1, limit: 1 }],
    scope,
  );
  assert.equal(fresh?.isError, false);
  assert.equal(fresh?.first.replace(trailer, ""), "last line CHANGED");

  const [routerView] = await runReads([{ ref: `eevee:${started.id}` }]);
  assert.equal(routerView?.isError, false);
  assert.ok(routerView?.first.includes(`?revision=${edited.revision}&offset=`));
  assert.ok(routerView?.first.includes("# Paged"));

  const currentRevision = (await readStoredTicket(project.harness, started.id, BACKGROUND_CONTEXT))
    .revision;
  cmScript = [
    "const run = async (start) => {",
    "  let current = start, acc = '', pages = 0;",
    "  while (current && pages < 10) {",
    "    pages++;",
    "    const part = await tools.open({ ref: current });",
    '    const m = part.match(/\\n\\[Continue Ticket: open\\(\\{ ref: "([^"]+)" \\}\\)\\]$/);',
    "    acc += m ? part.slice(0, m.index) : part;",
    "    current = m && m[1].includes('charOffset=') ? m[1] : null;",
    "  }",
    "  return { acc, pages };",
    "};",
    `const okRun = await run(${JSON.stringify(`eevee:${started.id}?revision=${currentRevision}&offset=${longLineNumber}`)});`,
    `const stale = await tools.open({ ref: ${JSON.stringify(`eevee:${started.id}?revision=${initialRevision}&offset=${longLineNumber + 1}`)} }).then(() => 'ALLOWED', (e) => String(e));`,
    `const exact = okRun.acc === ${JSON.stringify(longLine)};`,
    "const rejected = stale !== 'ALLOWED' && stale.includes('revision') && stale.includes('re-read');",
    "const leaked = stale.includes('BEGIN-x');",
    "return ['CM-RESULT exact=' + exact, 'pages=' + okRun.pages, 'rejected=' + rejected, 'leaked=' + leaked].join(' ');",
  ].join("\n");
  await routerSendTicket(
    project,
    started.id,
    { kind: "send", workerId: started.workerId },
    "CM-TICKET-SCRIPT",
  );
  await waitFor(async () => {
    const conv = await project.harness.conversation(
      workerConversationId(started.workerId),
      BACKGROUND_CONTEXT,
    );
    const entries = await conv?.entries({ order: "descending" }, 10, undefined, BACKGROUND_CONTEXT);
    return (entries?.items ?? []).some((entry) =>
      entry.model?.some(
        (m) =>
          m.role === "toolResult" &&
          m.toolName === "codemode" &&
          messageText(m).includes("CM-RESULT"),
      ),
    );
  }, "Code Mode ticket pagination result");
  const cmConv = await project.harness.conversation(
    workerConversationId(started.workerId),
    BACKGROUND_CONTEXT,
  );
  const cmEntries = await cmConv?.entries(
    { order: "descending" },
    20,
    undefined,
    BACKGROUND_CONTEXT,
  );
  const cmResult = (cmEntries?.items ?? [])
    .flatMap((entry) => entry.model ?? [])
    .find((m) => m.role === "toolResult" && m.toolName === "codemode");
  const cmText = cmResult ? messageText(cmResult) : "";
  assert.match(cmText, /exact=true/);
  assert.match(cmText, /pages=3/);
  assert.match(cmText, /rejected=true/);
  assert.match(cmText, /leaked=false/);
});

test("queued assignment activation admits the Ticket text at activation time", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("Done.")) });
  t.after(() => f.close());
  const { project } = f;
  const { id, workerId } = await startTicket(project, {
    title: "Initial title",
    content: "# Spec\n\nQUEUED-OLD-RULE\n",
    prompt: "First task",
  });
  await waitFor(() => isProjectQuiet(project), "worker idle");
  const convId = workerConversationId(workerId);
  const conv = await project.harness.conversation(convId, BACKGROUND_CONTEXT);
  assert.ok(conv);

  await project.harness.commit(async (tx) => {
    delete (await tx.doc(AgentScheduleDoc)).deliveryFrom[convId];
    await submitInput(
      tx,
      conv,
      {
        conversationId: convId,
        requestId: "test-queued-activation-1",
        content: "Personal scope stays fixed.",
        kind: "assignment",
      },
      "defer",
    );
    const doc = await tx.doc(TicketDoc, id, null);
    assert.ok(doc.ticket);
    assert.equal(doc.ticket.content.includes("QUEUED-OLD-RULE"), true);
    doc.ticket.content = "# Spec\n\nACTIVATION-TIME-NEW-RULE\n";
    doc.ticket.revision += 1;
    doc.ticket.contentUpdatedAt = Date.now();

    const startedRun = await activateInput(tx, convId, conv, true);
    assert.equal(startedRun, true);
  }, BACKGROUND_CONTEXT);

  const entries = await conv.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
  const lastUser = entries.items
    .toReversed()
    .flatMap((entry) => entry.model ?? [])
    .find((m) => m.role === "user");
  const text = lastUser ? messageText(lastUser) : "";
  assert.ok(text.includes("ACTIVATION-TIME-NEW-RULE"));
  assert.ok(!text.includes("QUEUED-OLD-RULE"));
  assert.ok(text.includes("[Assignment]\nPersonal scope stays fixed."));
});
