import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ConversationSnapshotEventSchema,
  CreateProjectResponseSchema,
  DeleteTicketResponseSchema,
  InboxItemResponseSchema,
  KillTicketTaskResponseSchema,
  ListEntriesResponseSchema,
  ListTicketTasksResponseSchema,
  ProjectStateSchema,
  parseWithSchema,
  ReadTicketTaskResponseSchema,
  TicketViewResponseSchema,
} from "@eevee/protocol";
import {
  lastUserOrToolMessage,
  type ScriptedOpenAiTurn,
  startE2eFixture,
  waitFor,
  waitForChildExit,
} from "./e2e-harness.ts";

test("Step 4b E2E: ticket CRUD/edit/start/pause/retry/accept/fork/cancel, inbox answer/dismiss, logs, and task controls", async () => {
  const nodeBin = JSON.stringify(process.execPath.replace(/\\/g, "/"));
  const longTaskCmd = `${nodeBin} -e 'let i=0; const t=setInterval(()=>{ i++; process.stdout.write("line-"+i+"\\n"); }, 50); setTimeout(()=>clearInterval(t), 60000);'`;

  let monitoredTicketId: string | undefined;
  let ticketFailAttempt = 0;

  const fixture = await startE2eFixture({
    resolveTurn: (request): ScriptedOpenAiTurn => {
      const last = lastUserOrToolMessage(request);
      if (last.role === "user") {
        if (last.text.includes("Plan deployment")) {
          return {
            toolCalls: [
              {
                name: "ask_user",
                arguments: {
                  kind: "question",
                  ...(monitoredTicketId === undefined ? {} : { ticketId: monitoredTicketId }),
                  questions: [
                    {
                      question: "Target environment?",
                      options: ["staging", "prod"],
                      recommended: "staging",
                    },
                    { question: "Region?" },
                  ],
                },
              },
              {
                name: "ask_user",
                arguments: {
                  kind: "review",
                  summary: "Check rollout plan before shipping.",
                },
              },
            ],
          };
        }
        if (last.text.includes("User answered inbox item inb-1")) {
          return { textChunks: ["Recorded staging/us-east-1 decision."] };
        }
        if (last.text.includes("User dismissed review inbox item inb-2")) {
          return { textChunks: ["Acknowledged review dismissal."] };
        }
        if (last.text.includes("Start long monitor task")) {
          return {
            toolCalls: [
              {
                name: "bash",
                arguments: {
                  command: longTaskCmd,
                  background: true,
                },
              },
            ],
          };
        }
        if (last.text.includes("Run slow check now")) {
          return {
            textChunks: [
              "Starting slow check... ",
              ...Array.from({ length: 35 }, (_, idx) => `step-${idx + 1} `),
            ],
            chunkDelayMs: 90,
          };
        }
        if (last.text.includes("Trigger ticket failure")) {
          ticketFailAttempt += 1;
          if (ticketFailAttempt === 1) {
            return {
              status: 400,
              errorBody: { error: { message: "Ticket worker simulated 400 failure" } },
            };
          }
          return { textChunks: ["Recovered after ticket retry!"] };
        }
        if (last.text.includes("cancelled by the user")) {
          return { textChunks: ["Monitor task-1 cancelled by user."] };
        }
        if (last.text.includes("Monitor task-1 cancelled by user.")) {
          return { textChunks: ["Acknowledged task-1 cancellation."] };
        }
        if (last.text.includes("execution failed:")) {
          return { textChunks: ["Noted worker failure notice."] };
        }
        if (last.text.includes("Quick forked run")) {
          return {
            textChunks: [
              "Forked check running... ",
              ...Array.from({ length: 20 }, (_, i) => `f${i} `),
            ],
            chunkDelayMs: 80,
          };
        }
      }

      if (last.role === "tool") {
        if (last.toolName === "ask_user") {
          return { textChunks: ["Awaiting user response in Inbox."] };
        }
        if (last.text.includes("Started background task task-1")) {
          return { textChunks: ["Monitor task-1 started."] };
        }
      }

      throw new Error(`Unexpected scripted OpenAI request: ${JSON.stringify(last)}`);
    },
  });

  try {
    const configSetRes = await fixture.runCli([
      "config",
      "set",
      "--router-model",
      "mock/test-model",
      "--worker-model",
      "mock/test-model",
      "--json",
    ]);
    assert.equal(configSetRes.code, 0, configSetRes.stderr);

    const createRes = await fixture.runCli([
      "project",
      "create",
      fixture.workspaceDir,
      "--title",
      "Ops Demo",
      "--json",
    ]);
    assert.equal(createRes.code, 0, createRes.stderr);
    const projectId = parseWithSchema(CreateProjectResponseSchema, JSON.parse(createRes.stdout))
      .project.id;

    // 1. Ticket new / list / show / edit / revision_conflict / delete
    const newTicketRes = await fixture.runCli([
      "ticket",
      "new",
      "Monitor deployment",
      "-p",
      projectId,
      "--body",
      "Initial monitoring spec.",
      "--todo",
      "Start monitor",
      "--todo",
      "Drop me",
      "--json",
    ]);
    assert.equal(newTicketRes.code, 0, newTicketRes.stderr);
    const createdTicket = parseWithSchema(
      TicketViewResponseSchema,
      JSON.parse(newTicketRes.stdout),
    ).ticket;
    const tid1 = createdTicket.ticket.id;
    monitoredTicketId = tid1;
    assert.equal(createdTicket.ticket.status, "draft");
    assert.equal(createdTicket.ticket.revision, 1);
    assert.equal(createdTicket.ticket.todos.length, 2);
    const todo1Id = createdTicket.ticket.todos[0]?.id;
    const todo2Id = createdTicket.ticket.todos[1]?.id;
    assert.ok(todo1Id && todo2Id);

    const tempDraftRes = await fixture.runCli([
      "ticket",
      "new",
      "Throwaway draft",
      "-p",
      projectId,
      "--json",
    ]);
    assert.equal(tempDraftRes.code, 0, tempDraftRes.stderr);
    const tempTid = parseWithSchema(TicketViewResponseSchema, JSON.parse(tempDraftRes.stdout))
      .ticket.ticket.id;

    const delRes = await fixture.runCli(["ticket", "delete", tempTid, "-p", projectId, "--json"]);
    assert.equal(delRes.code, 0, delRes.stderr);
    const deleted = parseWithSchema(DeleteTicketResponseSchema, JSON.parse(delRes.stdout));
    assert.equal(deleted.id, tempTid);

    const listDraftsRes = await fixture.runCli(["ticket", "list", "--status", "draft"]);
    assert.equal(listDraftsRes.code, 0, listDraftsRes.stderr);
    assert.ok(listDraftsRes.stdout.includes(tid1), listDraftsRes.stdout);
    assert.equal(listDraftsRes.stdout.includes(tempTid), false);

    const showDraftRes = await fixture.runCli(["ticket", "show", tid1, "--json"]);
    assert.equal(showDraftRes.code, 0, showDraftRes.stderr);
    const showDraft = JSON.parse(showDraftRes.stdout) as {
      displayStatus: string;
      allowedActions: string[];
      ticket: { revision: number };
    };
    assert.equal(showDraft.displayStatus, "draft");
    assert.deepEqual(showDraft.allowedActions, ["edit", "delete", "start"]);

    const editRes = await fixture.runCli([
      "ticket",
      "edit",
      tid1,
      "--body",
      "Updated monitoring spec.",
      "--add-todo",
      "Verify logs",
      "--update-todo",
      `${todo1Id}=in_progress:Start monitor task`,
      "--remove-todo",
      todo2Id,
      "--json",
    ]);
    assert.equal(editRes.code, 0, editRes.stderr);
    const edited = parseWithSchema(TicketViewResponseSchema, JSON.parse(editRes.stdout)).ticket;
    assert.equal(edited.ticket.revision, 2);
    assert.equal(edited.ticket.body, "Updated monitoring spec.");
    assert.equal(edited.ticket.todos.length, 2);
    assert.equal(edited.ticket.todos[0]?.status, "in_progress");
    assert.equal(edited.ticket.todos[0]?.content, "Start monitor task");
    assert.equal(edited.ticket.todos[1]?.content, "Verify logs");

    const conflictRes = await fixture.runCli([
      "ticket",
      "edit",
      tid1,
      "--body",
      "Stale update",
      "--expected-revision",
      "1",
    ]);
    assert.equal(conflictRes.code, 1);
    assert.ok(conflictRes.stderr.includes("[revision_conflict]"), conflictRes.stderr);

    // 2. Start ticket -> background task task-1 starts
    const startRes = await fixture.runCli([
      "ticket",
      "start",
      tid1,
      "--prompt",
      "Start long monitor task in background.",
      "--json",
    ]);
    assert.equal(startRes.code, 0, startRes.stderr);
    const started = parseWithSchema(TicketViewResponseSchema, JSON.parse(startRes.stdout)).ticket;
    assert.equal(started.ticket.status, "open");

    await waitFor(async () => {
      const state = await fixture.client.getProjectState(projectId);
      const t = state.tickets.find((view) => view.ticket.id === tid1);
      return t?.tasks.some((task) => task.id === "task-1" && task.status === "running") ?? false;
    }, "ticket to start background task-1");

    // 3. Router ask_user -> Inbox list, ticket show (needs_you), answer, dismiss
    const sendRouter = await fixture.runCli([
      "send",
      "Plan deployment and confirm target",
      "-p",
      projectId,
      "--wait",
    ]);
    assert.equal(sendRouter.code, 0, sendRouter.stderr);

    await waitFor(async () => {
      const state = await fixture.client.getProjectState(projectId);
      return (
        state.inbox.some((item) => item.id === "inb-1" && item.status === "pending") &&
        state.inbox.some((item) => item.id === "inb-2" && item.status === "pending")
      );
    }, "inbox items inb-1 and inb-2 to appear");

    const inboxHuman = await fixture.runCli(["inbox", "-p", projectId]);
    assert.equal(inboxHuman.code, 0, inboxHuman.stderr);
    assert.ok(inboxHuman.stdout.includes("inb-1 [question]"), inboxHuman.stdout);
    assert.ok(inboxHuman.stdout.includes("inb-2 [review]"), inboxHuman.stdout);

    const showNeedsYou = await fixture.runCli(["ticket", "show", tid1]);
    assert.equal(showNeedsYou.code, 0, showNeedsYou.stderr);
    assert.ok(showNeedsYou.stdout.includes("displayStatus=needs_you"), showNeedsYou.stdout);
    assert.ok(showNeedsYou.stdout.includes("inb-1"), showNeedsYou.stdout);

    const answerRes = await fixture.runCli([
      "inbox",
      "answer",
      "inb-1",
      "staging",
      "us-east-1",
      "-p",
      projectId,
      "--json",
    ]);
    assert.equal(answerRes.code, 0, answerRes.stderr);
    const answered = parseWithSchema(InboxItemResponseSchema, JSON.parse(answerRes.stdout));
    assert.equal(answered.item.id, "inb-1");
    assert.equal(answered.item.status, "answered");
    assert.equal(answered.item.payload.kind, "question");
    if (answered.item.payload.kind === "question") {
      assert.deepEqual(answered.item.payload.answers, ["staging", "us-east-1"]);
    }

    const dismissRes = await fixture.runCli([
      "inbox",
      "dismiss",
      "inb-2",
      "-p",
      projectId,
      "--json",
    ]);
    assert.equal(dismissRes.code, 0, dismissRes.stderr);
    const dismissed = parseWithSchema(InboxItemResponseSchema, JSON.parse(dismissRes.stdout));
    assert.equal(dismissed.item.status, "dismissed");

    const inboxAll = await fixture.runCli(["inbox", "--all", "-p", projectId, "--json"]);
    assert.equal(inboxAll.code, 0, inboxAll.stderr);
    const allItems = (
      JSON.parse(inboxAll.stdout) as { items: Array<{ id: string; status: string }> }
    ).items;
    assert.equal(allItems.length, 2);

    // 4. Stream ticket logs + direct send + pause + invalid retry + failure + valid retry
    const logsTicket = fixture.spawnCli(["logs", tid1, "-p", projectId]);
    await logsTicket.waitForStdout((out) => out.includes("Monitor task-1 started."), 15_000);

    const sendTicketSlow = await fixture.runCli([
      "send",
      "Run slow check now",
      "-p",
      projectId,
      "-t",
      tid1,
      "--json",
    ]);
    assert.equal(sendTicketSlow.code, 0, sendTicketSlow.stderr);

    await logsTicket.waitForStdout((out) => out.includes("Starting slow check..."), 15_000);

    const pauseTicketRes = await fixture.runCli([
      "ticket",
      "pause",
      tid1,
      "-p",
      projectId,
      "--json",
    ]);
    assert.equal(pauseTicketRes.code, 0, pauseTicketRes.stderr);

    // Retry when not failed must be rejected with invalid_action
    const invalidRetry = await fixture.runCli(["ticket", "retry", tid1, "-p", projectId]);
    assert.equal(invalidRetry.code, 1);
    assert.ok(invalidRetry.stderr.includes("[invalid_action]"), invalidRetry.stderr);

    // Trigger model failure on ticket, verify retry succeeds
    const failTicketRes = await fixture.runCli([
      "send",
      "Trigger ticket failure",
      "-p",
      projectId,
      "-t",
      tid1,
      "--wait",
    ]);
    assert.equal(failTicketRes.code, 1);
    assert.ok(
      failTicketRes.stderr.includes("Ticket worker simulated 400 failure") ||
        failTicketRes.stderr.includes("model_error"),
      failTicketRes.stderr,
    );

    // Note: task-1 is still active, so read task logs before killing task-1
    let firstRead = parseWithSchema(
      ReadTicketTaskResponseSchema,
      JSON.parse(
        (
          await fixture.runCli([
            "logs",
            tid1,
            "task-1",
            "--no-follow",
            "--mode",
            "head",
            "--bytes",
            "256",
            "--json",
          ])
        ).stdout,
      ),
    );
    await waitFor(async () => {
      const res = await fixture.runCli([
        "logs",
        tid1,
        "task-1",
        "--no-follow",
        "--mode",
        "head",
        "--bytes",
        "256",
        "--json",
      ]);
      assert.equal(res.code, 0, res.stderr);
      firstRead = parseWithSchema(ReadTicketTaskResponseSchema, JSON.parse(res.stdout));
      return (
        firstRead.output.text.includes("line-1\n") && firstRead.output.text.includes("line-2\n")
      );
    }, "task-1 to emit initial lines");

    const sinceOffset = firstRead.output.endByte;
    let incRead = firstRead;
    await waitFor(async () => {
      const res = await fixture.runCli([
        "task",
        "read",
        tid1,
        "task-1",
        "--since-bytes",
        String(sinceOffset),
        "--json",
      ]);
      assert.equal(res.code, 0, res.stderr);
      incRead = parseWithSchema(ReadTicketTaskResponseSchema, JSON.parse(res.stdout));
      return incRead.output.endByte > sinceOffset;
    }, "incremental output beyond sinceOffset");
    assert.equal(incRead.output.fromByte, sinceOffset);
    assert.equal(incRead.output.text.includes("line-1\n"), false);

    const projectListJson = await fixture.runCli([
      "task",
      "list",
      "-p",
      projectId,
      "--status",
      "active",
      "--json",
    ]);
    assert.equal(projectListJson.code, 0, projectListJson.stderr);
    const listedProject = JSON.parse(projectListJson.stdout) as {
      tasks: Array<{ ticketId?: string; id: string; status: string }>;
    };
    assert.equal(listedProject.tasks.length, 1);
    assert.equal(listedProject.tasks[0]?.ticketId, tid1);
    assert.equal(listedProject.tasks[0]?.id, "task-1");

    const ticketListJson = await fixture.runCli([
      "task",
      "list",
      projectId,
      tid1,
      "--status",
      "active",
      "--json",
    ]);
    assert.equal(ticketListJson.code, 0, ticketListJson.stderr);
    const listedTicket = parseWithSchema(
      ListTicketTasksResponseSchema,
      JSON.parse(ticketListJson.stdout),
    );
    assert.equal(listedTicket.tasks.length, 1);

    await waitFor(async () => {
      const res = await fixture.runCli([
        "logs",
        tid1,
        "task-1",
        "--filter",
        "/^line-2$/",
        "--context",
        "1",
        "--end-byte",
        String(sinceOffset + 256),
        "--json",
      ]);
      assert.equal(res.code, 0, res.stderr);
      const filtered = parseWithSchema(ReadTicketTaskResponseSchema, JSON.parse(res.stdout));
      return (
        filtered.output.matchedLines === 1 &&
        filtered.output.endByte <= sinceOffset + 256 &&
        filtered.output.text.includes("1- line-1") &&
        filtered.output.text.includes("2: line-2") &&
        filtered.output.text.includes("3- line-3")
      );
    }, "task-1 filtered read with context lines");

    const logsTaskFollow = fixture.spawnCli(["logs", tid1, "task-1"]);
    await logsTaskFollow.waitForStdout(
      (out) => out.includes(`Ticket ${tid1} task task-1 [running]`) && out.includes("line-"),
      15_000,
    );

    const killRes = await fixture.runCli(["task", "kill", tid1, "task-1", "--json"]);
    assert.equal(killRes.code, 0, killRes.stderr);
    const killed = parseWithSchema(KillTicketTaskResponseSchema, JSON.parse(killRes.stdout));
    assert.equal(killed.task.status, "cancelled");
    assert.equal(killed.task.cancelReason, "user");

    const logsTaskExit = await waitForChildExit(logsTaskFollow.child, 15_000);
    assert.equal(logsTaskExit.code, 0, logsTaskFollow.stderr());
    assert.ok(logsTaskFollow.stdout().includes("cancelled (reason user)"));
    assert.ok(logsTaskFollow.stdout().includes("[end] completed"));

    await waitFor(async () => {
      const workerEntries = await fixture.client.listTicketEntries(projectId, tid1, { limit: 500 });
      return workerEntries.entries.some((e) =>
        JSON.stringify(e).includes("Monitor task-1 cancelled by user."),
      );
    }, "worker to settle after user kill steer notice");

    // Now test ticket retry after a clean failure with no active tasks
    ticketFailAttempt = 0;
    const cleanFailRes = await fixture.runCli([
      "send",
      "Trigger ticket failure",
      "-p",
      projectId,
      "-t",
      tid1,
      "--wait",
    ]);
    assert.equal(cleanFailRes.code, 1);

    await waitFor(async () => {
      const state = await fixture.client.getProjectState(projectId);
      return state.tickets.find((v) => v.ticket.id === tid1)?.activity === "failed";
    }, "ticket activity to become failed");

    const retryTicketRes = await fixture.runCli([
      "ticket",
      "retry",
      tid1,
      "-p",
      projectId,
      "--json",
    ]);
    assert.equal(retryTicketRes.code, 0, retryTicketRes.stderr);

    await logsTicket.waitForStdout((out) => out.includes("Recovered after ticket retry!"), 15_000);
    await logsTicket.stop();

    // 5. Accept -> Fork -> Start -> Cancel
    const acceptRes = await fixture.runCli([
      "ticket",
      "accept",
      tid1,
      "--note",
      "All checks passed",
      "--json",
    ]);
    assert.equal(acceptRes.code, 0, acceptRes.stderr);
    const accepted = parseWithSchema(TicketViewResponseSchema, JSON.parse(acceptRes.stdout)).ticket;
    assert.equal(accepted.ticket.status, "done");
    assert.equal(accepted.ticket.note, "All checks passed");

    const forkRes = await fixture.runCli(["ticket", "fork", tid1, "--json"]);
    assert.equal(forkRes.code, 0, forkRes.stderr);
    const forked = parseWithSchema(TicketViewResponseSchema, JSON.parse(forkRes.stdout)).ticket;
    assert.equal(forked.ticket.status, "draft");
    assert.equal(forked.ticket.sourceTicketId, tid1);

    const startForkRes = await fixture.runCli([
      "ticket",
      "start",
      forked.ticket.id,
      "--prompt",
      "Quick forked run",
      "--json",
    ]);
    assert.equal(startForkRes.code, 0, startForkRes.stderr);

    const cancelRes = await fixture.runCli([
      "ticket",
      "cancel",
      forked.ticket.id,
      "--note",
      "Superseded",
      "--json",
    ]);
    assert.equal(cancelRes.code, 0, cancelRes.stderr);
    const cancelled = parseWithSchema(
      TicketViewResponseSchema,
      JSON.parse(cancelRes.stdout),
    ).ticket;
    assert.equal(cancelled.ticket.status, "cancelled");
    assert.equal(cancelled.ticket.note, "Superseded");

    const finalState = parseWithSchema(
      ProjectStateSchema,
      await fixture.client.getProjectState(projectId),
    );
    assert.equal(finalState.tickets.length, 2);
  } finally {
    await fixture.cleanup();
  }
});

test("Step 4b E2E: logs reconnect with lastEventId delivers only missed entries and listRouterEntries paginates full history", async () => {
  const fixture = await startE2eFixture({
    resolveTurn: (request): ScriptedOpenAiTurn => {
      const last = lastUserOrToolMessage(request);
      if (last.role === "user") {
        if (last.text.includes("First turn")) {
          return { textChunks: ["Alpha response complete."] };
        }
        if (last.text.includes("Second turn")) {
          return { textChunks: ["Beta response complete."] };
        }
        if (last.text.includes("Third turn")) {
          return { textChunks: ["Gamma response complete."] };
        }
      }
      throw new Error(`Unexpected scripted OpenAI request: ${JSON.stringify(last)}`);
    },
  });

  try {
    const configSetRes = await fixture.runCli([
      "config",
      "set",
      "--router-model",
      "mock/test-model",
      "--worker-model",
      "mock/test-model",
      "--json",
    ]);
    assert.equal(configSetRes.code, 0, configSetRes.stderr);

    const createRes = await fixture.runCli([
      "project",
      "create",
      fixture.workspaceDir,
      "--title",
      "Resume Demo",
      "--json",
    ]);
    assert.equal(createRes.code, 0, createRes.stderr);
    const projectId = parseWithSchema(CreateProjectResponseSchema, JSON.parse(createRes.stdout))
      .project.id;

    const ac1 = new AbortController();
    let savedEventId: string | undefined;
    const firstStreamLoop = (async () => {
      for await (const event of fixture.client.streamRouter(projectId, { signal: ac1.signal })) {
        if (event.type === "snapshot" || event.type === "patch") {
          if (event.eventId !== undefined) savedEventId = event.eventId;
          if (JSON.stringify(event.view.entries).includes("Alpha response complete.")) {
            ac1.abort();
          }
        }
      }
    })();

    const send1 = await fixture.runCli(["send", "First turn", "-p", projectId, "--json"]);
    assert.equal(send1.code, 0, send1.stderr);
    await firstStreamLoop;

    assert.ok(savedEventId !== undefined, "expected eventId after turn 1");
    const lastSeenId = Number(savedEventId);
    assert.ok(Number.isSafeInteger(lastSeenId) && lastSeenId >= 1);

    const send2 = await fixture.runCli(["send", "Second turn", "-p", projectId, "--wait"]);
    assert.equal(send2.code, 0, send2.stderr);

    const ac2 = new AbortController();
    let resumedSnapshotEntries: number[] = [];
    let resumedSnapshotBefore: number | undefined;
    let resumedText = "";
    let thirdTurnEventId: string | undefined;

    const resumedLoop = (async () => {
      for await (const event of fixture.client.streamRouter(projectId, {
        lastEventId: savedEventId,
        signal: ac2.signal,
      })) {
        if (event.type === "snapshot") {
          resumedSnapshotEntries = event.view.entries.map((entry) => entry.id);
          resumedSnapshotBefore = event.view.before;
          resumedText = JSON.stringify(event.view.entries);
        } else if (event.type === "patch") {
          if (event.eventId !== undefined) thirdTurnEventId = event.eventId;
          if (JSON.stringify(event.view.entries).includes("Gamma response complete.")) {
            ac2.abort();
          }
        }
      }
    })();

    await waitFor(() => resumedSnapshotBefore !== undefined, "resumed snapshot");
    assert.equal(resumedSnapshotBefore, lastSeenId);
    assert.ok(resumedSnapshotEntries.length >= 2);
    assert.ok(resumedSnapshotEntries.every((id) => id > lastSeenId));
    assert.equal(resumedText.includes("Alpha response complete."), false);
    assert.equal(resumedText.includes("First turn"), false);
    assert.ok(resumedText.includes("Beta response complete."));

    const send3 = await fixture.runCli(["send", "Third turn", "-p", projectId, "--json"]);
    assert.equal(send3.code, 0, send3.stderr);
    await resumedLoop;
    assert.ok(thirdTurnEventId !== undefined && Number(thirdTurnEventId) > lastSeenId);

    const cliLogsResumed = await fixture.runCli([
      "logs",
      "router",
      "-p",
      projectId,
      "--last-event-id",
      savedEventId,
      "--no-follow",
      "--json",
    ]);
    assert.equal(cliLogsResumed.code, 0, cliLogsResumed.stderr);
    const firstEvent = JSON.parse(cliLogsResumed.stdout.trim().split("\n")[0] ?? "{}") as {
      type?: string;
      view?: unknown;
    };
    assert.equal(firstEvent.type, "snapshot");
    const parsedSnapshot = parseWithSchema(ConversationSnapshotEventSchema, {
      view: firstEvent.view,
    });
    assert.equal(parsedSnapshot.view.before, lastSeenId);
    assert.ok(parsedSnapshot.view.entries.every((entry) => entry.id > lastSeenId));
    const cliResumedDump = JSON.stringify(parsedSnapshot.view.entries);
    assert.equal(cliResumedDump.includes("Alpha response complete."), false);
    assert.ok(cliResumedDump.includes("Beta response complete."));
    assert.ok(cliResumedDump.includes("Gamma response complete."));

    const ascIds: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await fixture.client.listRouterEntries(projectId, {
        order: "ascending",
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      });
      parseWithSchema(ListEntriesResponseSchema, page);
      ascIds.push(...page.entries.map((entry) => entry.id));
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    const descIds: number[] = [];
    cursor = undefined;
    do {
      const page = await fixture.client.listRouterEntries(projectId, {
        order: "descending",
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      });
      parseWithSchema(ListEntriesResponseSchema, page);
      descIds.push(...page.entries.map((entry) => entry.id));
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    assert.ok(ascIds.length >= 6);
    assert.deepEqual([...descIds].reverse(), ascIds);
  } finally {
    await fixture.cleanup();
  }
});
