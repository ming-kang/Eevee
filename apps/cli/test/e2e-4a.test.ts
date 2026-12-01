import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  ApiErrorSchema,
  ConversationSnapshotEventSchema,
  ConversationViewPayloadSchema,
  CreateProjectResponseSchema,
  GetProjectResponseSchema,
  HealthResponseSchema,
  ListProjectsResponseSchema,
  ProjectStateSchema,
  parseWithSchema,
} from "@eevee/protocol";
import { EeveeClient } from "@eevee/protocol/client";
import {
  lastUserOrToolMessage,
  type ScriptedOpenAiTurn,
  startE2eFixture,
  waitFor,
} from "./e2e-harness.ts";

test("Step 4a E2E: auth, doctor, setup, send --wait (ok/not_ready/error/abort), chat, state, and Router->Ticket handoff", async () => {
  let createdTicketId: string | undefined;

  const fixture = await startE2eFixture({
    modelsConfig: (baseUrl) => ({
      providers: {
        mock: {
          baseUrl,
          api: "openai-completions",
          models: [{ id: "test-model", reasoning: false }],
        },
      },
    }),
    resolveTurn: (request): ScriptedOpenAiTurn => {
      const last = lastUserOrToolMessage(request);
      if (last.role === "user") {
        if (last.text.includes("Say hello after setup")) {
          return { textChunks: ["Hello from ", "ready Router!"] };
        }
        if (last.text.includes("Trigger model error")) {
          return {
            status: 400,
            errorBody: { error: { message: "Simulated provider 400 error" } },
          };
        }
        if (last.text.includes("Slow turn to abort")) {
          return {
            textChunks: [
              "Working slowly... ",
              ...Array.from({ length: 40 }, (_, idx) => `part-${idx + 1} `),
            ],
            chunkDelayMs: 90,
          };
        }
        if (last.text.includes("Chat ping")) {
          return { textChunks: ["Chat pong!"] };
        }
        if (last.text.includes("Build the greeting file")) {
          return {
            toolCalls: [
              {
                name: "ticket",
                arguments: {
                  action: "create",
                  title: "Build greeting",
                  body: "Create hello.txt with a greeting.",
                },
              },
            ],
          };
        }
        if (last.text.includes("Create hello.txt")) {
          return {
            toolCalls: [
              {
                name: "write",
                arguments: { path: "hello.txt", content: "hello from e2e worker" },
              },
            ],
          };
        }
        if (last.text.includes("Created hello.txt cleanly.")) {
          return {
            textChunks: ["Ticket finished! ", "Result is ready."],
            chunkDelayMs: 30,
          };
        }
      }

      if (last.role === "tool") {
        if (last.toolName === "ticket" && last.text.includes("Created draft ticket ")) {
          const match = /ticket-[a-z0-9]{6}/.exec(last.text);
          if (match !== null) {
            createdTicketId = match[0];
            return {
              toolCalls: [
                {
                  name: "ticket",
                  arguments: { action: "start", ticketId: createdTicketId },
                },
              ],
            };
          }
        }
        if (last.toolName === "ticket" && last.text.includes("Started ticket ")) {
          return {
            textChunks: ["Delegating ", "work to ticket."],
            chunkDelayMs: 30,
          };
        }
        if (last.text.includes("hello.txt") || last.text.includes("Successfully wrote")) {
          return { textChunks: ["Created hello.txt cleanly."] };
        }
      }

      throw new Error(`Unexpected scripted OpenAI request: ${JSON.stringify(last)}`);
    },
  });

  try {
    // 1. Auth rejection returns unified ApiError
    const noAuthRes = await fetch(`${fixture.engineUrl}/api/health`);
    assert.equal(noAuthRes.status, 401);
    assert.equal(noAuthRes.headers.get("www-authenticate"), "Bearer");
    parseWithSchema(ApiErrorSchema, await noAuthRes.json());

    const badAuthRes = await fetch(`${fixture.engineUrl}/api/projects`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(badAuthRes.status, 401);
    parseWithSchema(ApiErrorSchema, await badAuthRes.json());

    const health = await fixture.client.health();
    parseWithSchema(HealthResponseSchema, health);
    assert.equal(health.ok, true);

    // 2. Unconfigured engine: ev doctor exits 1 with grouped readiness issues
    const doctorBefore = await fixture.runCli(["doctor"]);
    assert.equal(doctorBefore.code, 1, doctorBefore.stdout);
    assert.ok(doctorBefore.stdout.includes("Status: NOT READY"), doctorBefore.stdout);
    assert.ok(doctorBefore.stdout.includes("[router_model]"), doctorBefore.stdout);
    assert.ok(doctorBefore.stdout.includes("[worker_model]"), doctorBefore.stdout);

    const doctorBeforeJson = await fixture.runCli(["doctor", "--json"]);
    assert.equal(doctorBeforeJson.code, 1);
    const beforeReport = JSON.parse(doctorBeforeJson.stdout) as {
      ready: boolean;
      reachable: boolean;
      issues: Array<{ area: string; code: string }>;
    };
    assert.equal(beforeReport.ready, false);
    assert.equal(beforeReport.reachable, true);
    assert.ok(beforeReport.issues.some((issue) => issue.area === "router_model"));

    // 3. Invalid workspace rejected immediately with not_ready
    const missingDir = join(fixture.rootDir, "does-not-exist");
    const badProjectRes = await fixture.runCli(["project", "create", missingDir]);
    assert.equal(badProjectRes.code, 1);
    assert.ok(badProjectRes.stderr.includes("[not_ready]"), badProjectRes.stderr);

    // 4. Sending before models configured fails immediately with [not_ready] and exit 1
    const preSetupWs = join(fixture.rootDir, "pre-setup-ws");
    await mkdir(preSetupWs, { recursive: true });
    const preProjectRes = await fixture.runCli([
      "project",
      "create",
      preSetupWs,
      "--title",
      "Pre-setup",
      "--json",
    ]);
    assert.equal(preProjectRes.code, 0, preProjectRes.stderr);
    const preProjectId = parseWithSchema(
      CreateProjectResponseSchema,
      JSON.parse(preProjectRes.stdout),
    ).project.id;

    const notReadySend = await fixture.runCli([
      "send",
      "Will fail not_ready",
      "-p",
      preProjectId,
      "--wait",
    ]);
    assert.equal(notReadySend.code, 1);
    assert.ok(notReadySend.stderr.includes("[not_ready]"), notReadySend.stderr);

    const notReadySendJson = await fixture.runCli([
      "send",
      "Will fail not_ready json",
      "-p",
      preProjectId,
      "--wait",
      "--json",
    ]);
    assert.equal(notReadySendJson.code, 1);
    const notReadyJsonErr = JSON.parse(notReadySendJson.stderr) as {
      error: { code: string; message: string };
    };
    assert.equal(notReadyJsonErr.error.code, "not_ready");

    const rmPreRes = await fixture.runCli(["project", "remove", preProjectId, "--json"]);
    assert.equal(rmPreRes.code, 0, rmPreRes.stderr);

    // 5. Non-interactive ev setup configures provider via env var, default models, and initial project
    const setupRes = await fixture.runCli(
      [
        "setup",
        "--provider",
        "mock",
        "--api-key-env",
        "MOCK_SETUP_KEY",
        "--router-model",
        "mock/test-model",
        "--worker-model",
        "mock/test-model",
        "--workspace",
        fixture.workspaceDir,
        "--title",
        "E2E Demo",
        "--json",
      ],
      { env: { MOCK_SETUP_KEY: "test-key" } },
    );
    assert.equal(
      setupRes.code,
      0,
      `setup failed:\nstdout:\n${setupRes.stdout}\nstderr:\n${setupRes.stderr}`,
    );
    const setupOut = JSON.parse(setupRes.stdout) as {
      provider: { id: string; authMethod: string };
      project: { id: string; title: string };
      readiness: { ready: boolean; issues: unknown[] };
    };
    assert.equal(setupOut.provider.id, "mock");
    assert.equal(setupOut.provider.authMethod, "api_key");
    assert.equal(setupOut.project.title, "E2E Demo");
    assert.equal(setupOut.readiness.ready, true);
    const projectId = setupOut.project.id;

    // 6. ev doctor now reports READY with exit 0 and diagnostics summary
    const doctorAfter = await fixture.runCli(["doctor"]);
    assert.equal(doctorAfter.code, 0, doctorAfter.stderr);
    assert.ok(doctorAfter.stdout.includes("Status: READY"), doctorAfter.stdout);
    assert.ok(doctorAfter.stdout.includes("activeTickets="), doctorAfter.stdout);
    assert.ok(doctorAfter.stdout.includes("totalTickets="), doctorAfter.stdout);
    assert.ok(doctorAfter.stdout.includes("pendingInbox="), doctorAfter.stdout);
    assert.ok(doctorAfter.stdout.includes("dreamerRunning="), doctorAfter.stdout);

    const listRes = await fixture.runCli(["project", "list", "--json"]);
    assert.equal(listRes.code, 0, listRes.stderr);
    const listed = parseWithSchema(ListProjectsResponseSchema, JSON.parse(listRes.stdout));
    assert.equal(listed.projects.length, 1);
    assert.equal(listed.projects[0]?.id, projectId);
    parseWithSchema(GetProjectResponseSchema, await fixture.client.getProject(projectId));

    // 7. First Router reply via ev send --wait using workspace auto-resolution (no -p)
    const firstReply = await fixture.runCli(["send", "Say hello after setup", "--wait"]);
    assert.equal(firstReply.code, 0, firstReply.stderr);
    assert.ok(firstReply.stdout.includes("Hello from ready Router!"), firstReply.stdout);

    // 8. Router -> Ticket -> Worker write -> Natural Handoff + streams
    const streamAbort = new AbortController();
    const clientEvents: unknown[] = [];
    const clientWatchLoop = (async () => {
      const client = new EeveeClient({ baseUrl: fixture.engineUrl, token: fixture.engineToken });
      for await (const event of client.streamRouter(projectId, { signal: streamAbort.signal })) {
        clientEvents.push(event);
        if (event.type === "snapshot" || event.type === "patch") {
          parseWithSchema(ConversationViewPayloadSchema, event.view);
        }
      }
    })();

    const stateAbort = new AbortController();
    const stateStreamEvents: unknown[] = [];
    const stateStreamLoop = (async () => {
      for await (const event of fixture.client.streamProjectState(projectId, {
        signal: stateAbort.signal,
      })) {
        stateStreamEvents.push(event);
        if (event.type === "state") {
          parseWithSchema(ProjectStateSchema, event.state);
        }
      }
    })();

    const logsProc = fixture.spawnCli(["logs", "router", "-p", projectId]);
    await new Promise((resolve) => setTimeout(resolve, 200));

    const delegateRes = await fixture.runCli([
      "send",
      "Build the greeting file.",
      "-p",
      projectId,
      "--wait",
    ]);
    assert.equal(delegateRes.code, 0, delegateRes.stderr);
    assert.ok(delegateRes.stdout.includes("Delegating work to ticket."), delegateRes.stdout);

    const watchedText = await logsProc.waitForStdout(
      (stdout) =>
        stdout.includes("Delegating work to ticket.") &&
        stdout.includes("Ticket finished! Result is ready."),
      20_000,
    );
    await logsProc.stop();
    assert.equal(watchedText.split("Delegating work to ticket.").length - 1, 1);
    assert.equal(watchedText.split("Ticket finished! Result is ready.").length - 1, 1);
    assert.ok(watchedText.includes("[toolCall] ticket"));

    const written = await readFile(join(fixture.workspaceDir, "hello.txt"), "utf8");
    assert.equal(written, "hello from e2e worker");

    const stateJsonRes = await fixture.runCli(["state", "-p", projectId, "--json"]);
    assert.equal(stateJsonRes.code, 0, stateJsonRes.stderr);
    const state = parseWithSchema(ProjectStateSchema, JSON.parse(stateJsonRes.stdout));
    assert.equal(state.tickets.length, 1);
    assert.ok(createdTicketId !== undefined);
    assert.equal(state.tickets[0]?.ticket.id, createdTicketId);
    assert.equal(state.tickets[0]?.ticket.title, "Build greeting");
    assert.equal(state.tickets[0]?.ticket.status, "open");
    assert.equal(state.tickets[0]?.activity, "idle");

    const stateHumanRes = await fixture.runCli(["state", "-p", projectId]);
    assert.equal(stateHumanRes.code, 0, stateHumanRes.stderr);
    assert.ok(stateHumanRes.stdout.includes(`${createdTicketId} [active/idle]`));

    const logsNoFollow = await fixture.runCli([
      "logs",
      "router",
      "-p",
      projectId,
      "--from",
      "1",
      "--no-follow",
      "--json",
    ]);
    assert.equal(logsNoFollow.code, 0, logsNoFollow.stderr);
    const firstLogLine = JSON.parse(logsNoFollow.stdout.trim().split("\n")[0] ?? "{}") as {
      type?: string;
      view?: unknown;
    };
    assert.equal(firstLogLine.type, "snapshot");
    parseWithSchema(ConversationSnapshotEventSchema, { view: firstLogLine.view });

    const stateWatchProc = fixture.spawnCli(["state", "-p", projectId, "--watch", "--json"]);
    const stateNdjson = await stateWatchProc.waitForStdout((out) => out.includes("\n"), 10_000);
    await stateWatchProc.stop();
    const firstStateEvent = JSON.parse(stateNdjson.trim().split("\n")[0] ?? "{}") as {
      type?: string;
      state?: unknown;
    };
    assert.equal(firstStateEvent.type, "state");
    parseWithSchema(ProjectStateSchema, firstStateEvent.state);

    streamAbort.abort();
    stateAbort.abort();
    await Promise.all([clientWatchLoop, stateStreamLoop]);
    assert.ok(clientEvents.length >= 3);
    assert.ok(stateStreamEvents.length >= 2);

    // 9. ev send --wait surfaces model errors with exit code 1
    const modelErrRes = await fixture.runCli([
      "send",
      "Trigger model error",
      "-p",
      projectId,
      "--wait",
    ]);
    assert.equal(modelErrRes.code, 1, `expected exit 1, got ${modelErrRes.code}`);
    assert.ok(
      modelErrRes.stderr.includes("Simulated provider 400 error") ||
        modelErrRes.stderr.includes("model_error"),
      modelErrRes.stderr,
    );

    // 10. ev send --wait exits with code 2 when paused/aborted mid-turn
    const abortWaitProc = fixture.spawnCli([
      "send",
      "Slow turn to abort",
      "-p",
      projectId,
      "--wait",
    ]);
    await abortWaitProc.waitForStdout((out) => out.includes("Working slowly..."), 15_000);
    const pauseRes = await fixture.runCli(["pause", "-p", projectId, "--json"]);
    assert.equal(pauseRes.code, 0, pauseRes.stderr);
    const abortExit = await abortWaitProc.waitForExit(15_000);
    assert.equal(
      abortExit.code,
      2,
      `expected exit 2, got ${abortExit.code}\nstderr:${abortExit.stderr}`,
    );
    assert.ok(abortExit.stderr.includes("[aborted]"), abortExit.stderr);

    // Wait for router to settle to idle before starting chat
    await waitFor(
      async () => (await fixture.client.getProjectState(projectId)).router.activity === "idle",
      "router idle after pause",
    );

    // 11. ev chat interactive session (scripted stdin/stdout + slash commands + recoverable error + /exit)
    const chatProc = fixture.spawnCli(["chat", "-p", projectId], { pipeStdin: true });
    await chatProc.waitForStdout(
      (out) => out.includes(`Connected to project ${projectId}`),
      15_000,
    );

    chatProc.writeStdin("Chat ping\n");
    await chatProc.waitForStdout((out) => out.includes("Chat pong!"), 15_000);

    chatProc.writeStdin("/state\n");
    await chatProc.waitForStdout((out) => out.includes(`Project ${projectId} (state v`), 10_000);

    chatProc.writeStdin("/retry\n");
    await chatProc.waitForStderr((err) => err.includes("[invalid_action]"), 10_000);

    chatProc.writeStdin("/exit\n");
    const chatResult = await chatProc.waitForExit(10_000);
    assert.equal(chatResult.code, 0, chatResult.stderr);
  } finally {
    await fixture.cleanup();
  }
});
