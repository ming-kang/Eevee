import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EeveeApiError, EeveeClient } from "@eevee/protocol/client";
import type { Command } from "commander";
import {
  parseInboxId,
  parseIntRangeFlag,
  parseModelAndToolFlags,
  parseNonEmpty,
  parseNonNegativeIntFlag,
  parsePositiveIntFlag,
  parseTicketId,
  parseTodoUpdateFlag,
  parseToolOverridesFlag,
  parseToolsSettingsFlags,
} from "../src/args.ts";
import {
  CliExitError,
  EXIT_CANCELLED,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_SIGINT,
  formatApiError,
  formatCliError,
  resolveProjectId,
  runAbortableEngineCommand,
  runEngineCommand,
  runStreamCommand,
  withSignalAbort,
} from "../src/command-helpers.ts";
import { runChatSession } from "../src/commands/chat.ts";
import { formatDoctorReport } from "../src/commands/doctor.ts";
import { mergeMcpAddConfig } from "../src/commands/mcp.ts";
import { sendAndWait } from "../src/commands/send.ts";
import { runSetup } from "../src/commands/setup.ts";
import {
  appendAffectedRoles,
  ConversationWatchRenderer,
  formatAffectedRoles,
  formatInboxAnswered,
  formatInboxDismissed,
  formatInboxList,
  formatMcpLogs,
  formatMcpState,
  formatMcpStatus,
  formatModelProfiles,
  formatModels,
  formatProbeResult,
  formatProjectMcpState,
  formatProjectState,
  formatProjectUsage,
  formatProviderCatalog,
  formatProviderDetail,
  formatProviders,
  formatRefreshModels,
  formatReloadModels,
  formatSettings,
  formatSkillsList,
  formatSmokeTestResult,
  formatTaskList,
  formatTaskOutput,
  formatTicketDetail,
  formatTicketList,
  parseModelFlag,
  TaskWatchRenderer,
} from "../src/format.ts";
import { createProgram } from "../src/index.ts";
import { runMcpOAuthLogin, runProviderLogin } from "../src/login-ui.ts";
import { shouldSwitchMcpTransport } from "../src/mcp-config.ts";

test("CLI program registers core metadata and all Step 4a collaboration and daemon commands", () => {
  const program = createProgram({ EEVEE_HOME: "/tmp/eevee-cli-test" });
  assert.equal(program.name(), "ev");
  const commands = program.commands.map((command) => command.name());
  for (const expected of [
    "info",
    "start",
    "stop",
    "restart",
    "status",
    "web",
    "setup",
    "doctor",
    "chat",
    "send",
    "state",
    "pause",
    "retry",
    "ticket",
    "inbox",
    "logs",
    "task",
    "project",
  ]) {
    assert.ok(commands.includes(expected), `missing command ${expected}`);
  }
  for (const removed of ["board", "watch", "answer", "interrupt"]) {
    assert.equal(commands.includes(removed), false, `legacy command ${removed} must be removed`);
  }

  const sendCmd = program.commands.find((command) => command.name() === "send");
  assert.ok(sendCmd);
  for (const flag of ["--project", "--ticket", "--profile", "--model", "--wait", "--json"]) {
    assert.ok(
      sendCmd.options.some((opt) => opt.long === flag),
      `missing send flag ${flag}`,
    );
  }

  const ticketCmd = program.commands.find((command) => command.name() === "ticket");
  assert.ok(ticketCmd);
  assert.deepEqual(ticketCmd.commands.map((c) => c.name()).sort(), [
    "accept",
    "cancel",
    "compact",
    "delete",
    "edit",
    "fork",
    "list",
    "new",
    "pause",
    "retry",
    "show",
    "start",
  ]);

  const inboxCmd = program.commands.find((command) => command.name() === "inbox");
  assert.ok(inboxCmd);
  assert.deepEqual(inboxCmd.commands.map((c) => c.name()).sort(), ["answer", "dismiss"]);
  for (const flag of ["--project", "--all", "--watch", "--json"]) {
    assert.ok(
      inboxCmd.options.some((opt) => opt.long === flag),
      `missing inbox flag ${flag}`,
    );
  }

  const logsCmd = program.commands.find((command) => command.name() === "logs");
  assert.ok(logsCmd);
  assert.equal(logsCmd.registeredArguments.length, 2);
  for (const flag of [
    "--project",
    "--follow",
    "--no-follow",
    "--from",
    "--mode",
    "--bytes",
    "--since-bytes",
    "--end-byte",
    "--filter",
    "--context",
    "--json",
  ]) {
    assert.ok(
      logsCmd.options.some((opt) => opt.long === flag),
      `missing logs flag ${flag}`,
    );
  }

  const setupCmd = program.commands.find((command) => command.name() === "setup");
  assert.ok(setupCmd);
  for (const flag of [
    "--provider",
    "--api-key",
    "--api-key-env",
    "--router-model",
    "--worker-model",
    "--workspace",
    "--title",
    "--json",
  ]) {
    assert.ok(
      setupCmd.options.some((opt) => opt.long === flag),
      `missing setup flag ${flag}`,
    );
  }

  const taskCmd = program.commands.find((command) => command.name() === "task");
  assert.ok(taskCmd);
  assert.deepEqual(taskCmd.commands.map((c) => c.name()).sort(), ["kill", "list", "read", "watch"]);
});

test("CLI validates Step 4a flags/arguments and formats outputs cleanly", async () => {
  const program = createProgram({ EEVEE_HOME: "/tmp/eevee-cli-test" });
  program.exitOverride();

  await assert.rejects(
    program.parseAsync(["node", "ev", "send", "hi", "-t", "bad-ticket"]),
    /Invalid --ticket/,
  );
  await assert.rejects(
    program.parseAsync(["node", "ev", "send", "hi", "--profile", "fast"]),
    /--profile and --model require --ticket/,
  );
  await assert.rejects(program.parseAsync(["node", "ev", "logs", "bad-target"]), /Invalid tid/);
  await assert.rejects(
    program.parseAsync(["node", "ev", "logs", "router", "task-1"]),
    /Router does not have background tasks/,
  );
  await assert.rejects(
    program.parseAsync(["node", "ev", "logs", "ticket-a1b2c3", "--mode", "tail"]),
    /require \[taskId\]/,
  );
  await assert.rejects(
    program.parseAsync(["node", "ev", "inbox", "answer", "inb-0", "yes"]),
    /Invalid inboxId/,
  );
  await assert.rejects(
    program.parseAsync(["node", "ev", "inbox", "answer", "inb-1"]),
    /Provide answer\(s\) or --text/,
  );
  await assert.rejects(
    program.parseAsync(["node", "ev", "inbox", "answer", "inb-1", "a", "--text", "b"]),
    /Cannot combine positional answers with --text/,
  );
  await assert.rejects(
    program.parseAsync(["node", "ev", "ticket", "show", "not-a-ticket"]),
    /Invalid ticketId/,
  );
  await assert.rejects(
    program.parseAsync(["node", "ev", "ticket", "edit", "ticket-a1b2c3"]),
    /Specify at least one edit option/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "ev",
      "setup",
      "--provider",
      "mock",
      "--api-key",
      "k",
      "--api-key-env",
      "ENV_K",
    ]),
    /Cannot combine --api-key and --api-key-env/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "ev",
      "task",
      "read",
      "demo",
      "ticket-a1b2c3",
      "task-1",
      "--mode",
      "middle",
    ]),
    /Invalid --mode/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "ev",
      "task",
      "read",
      "demo",
      "ticket-a1b2c3",
      "task-1",
      "--since-bytes",
      "-1",
    ]),
    /Invalid --since-bytes/,
  );

  assert.equal(
    formatInboxAnswered({
      id: "inb-1",
      kind: "question",
      status: "answered",
      payload: { kind: "question", items: [{ question: "Port?" }], answers: ["8080"] },
      createdAt: 1,
      updatedAt: 2,
    }),
    "Answered inbox item inb-1 (1 answer)",
  );
  assert.equal(
    formatInboxDismissed({
      id: "inb-2",
      kind: "review",
      status: "dismissed",
      payload: { kind: "review", summary: "Check PR" },
      createdAt: 1,
      updatedAt: 2,
    }),
    "Dismissed review inbox item inb-2",
  );

  const formattedTask = formatTaskOutput("ticket-a1b2c3", {
    task: {
      id: "task-1",
      command: "node -e 'console.log(1)'",
      status: "running",
      startedAt: 1,
    },
    output: {
      text: "line1\nline2\n",
      totalBytes: 12,
      truncated: false,
      fromByte: 0,
      endByte: 12,
    },
  });
  assert.ok(formattedTask.includes("Ticket ticket-a1b2c3 task task-1 [running]"));
  assert.ok(formattedTask.includes("Bytes 0..12 of 12"));
  assert.ok(formattedTask.includes("line1\nline2"));
});

test("eevee info prints resolved layout including tokenFile and stateFile", async () => {
  const home = join("/tmp", "eevee-cli-info-test");
  const program = createProgram({ EEVEE_HOME: home });
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  try {
    await program.parseAsync(["node", "eevee", "info"]);
  } finally {
    console.log = originalLog;
  }

  assert.equal(logs.length, 1);
  const parsed = JSON.parse(logs[0] ?? "{}") as Record<string, unknown>;
  assert.equal(parsed.tokenFile, join(parsed.home as string, "engine.token"));
  assert.equal(parsed.stateFile, join(parsed.home as string, "engine.json"));
});

test("eevee status reports stopped without a runtime state", async () => {
  const program = createProgram({ EEVEE_HOME: "/tmp/eevee-cli-stopped-test" });
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  try {
    await program.parseAsync(["node", "eevee", "status", "--json"]);
  } finally {
    console.log = originalLog;
  }
  assert.deepEqual(JSON.parse(logs[0] ?? "{}"), { status: "stopped", restartCount: 0 });
});

test("parseModelFlag, formatProjectState, formatTicketDetail, formatTicketList, and formatInboxList handle rich views", () => {
  assert.deepEqual(parseModelFlag("openrouter/anthropic/claude-3.7", "--router-model"), {
    provider: "openrouter",
    modelId: "anthropic/claude-3.7",
  });
  assert.throws(() => parseModelFlag("noslash", "--router-model"), /provider/);
  assert.throws(() => parseModelFlag("/model", "--router-model"), /provider/);
  assert.throws(() => parseModelFlag("provider/", "--router-model"), /provider/);

  const openTicket = {
    ticket: {
      id: "ticket-a1b2c3",
      title: "Build",
      body: "Build spec",
      todos: [
        { id: "todo-111111", content: "Step 1", status: "completed" as const },
        { id: "todo-222222", content: "Step 2", status: "pending" as const },
      ],
      status: "open" as const,
      revision: 3,
      execution: {
        conversationId: 2,
        cwd: "/ws",
        epoch: 1,
        model: { provider: "mock", modelId: "m1" },
      },
      createdAt: 1,
      updatedAt: 2,
    },
    displayStatus: "needs_you" as const,
    activity: "running" as const,
    activeTaskCount: 1,
    tasks: [
      {
        id: "task-1",
        command: "npm test",
        status: "running" as const,
        startedAt: 10,
      },
    ],
    pendingInboxCount: 1,
  };
  const draftTicket = {
    ticket: {
      id: "ticket-d4e5f6",
      title: "Draft idea",
      body: "",
      todos: [],
      status: "draft" as const,
      revision: 1,
      createdAt: 2,
      updatedAt: 2,
    },
    displayStatus: "draft" as const,
    activeTaskCount: 0,
    tasks: [],
    pendingInboxCount: 0,
  };
  const inboxItem = {
    id: "inb-1",
    ticketId: "ticket-a1b2c3",
    kind: "question" as const,
    status: "pending" as const,
    payload: {
      kind: "question" as const,
      items: [{ question: "Target port?", options: ["8080", "3000"], recommended: "8080" }],
    },
    createdAt: 2,
    updatedAt: 2,
  };

  const stateOut = formatProjectState({
    projectId: "demo",
    version: 4,
    router: { activity: "idle", model: { provider: "mock", modelId: "m1" } },
    tickets: [openTicket, draftTicket],
    inbox: [inboxItem],
  });
  assert.ok(stateOut.includes("Project demo (state v4)"));
  assert.ok(stateOut.includes("Router: idle (mock/m1)"));
  assert.ok(stateOut.includes("ticket-a1b2c3 [needs_you/running] (rev 3) Build"));
  assert.ok(stateOut.includes("ticket-d4e5f6 [draft] (rev 1) Draft idea"));
  assert.ok(stateOut.includes("inb-1 [question] (ticket-a1b2c3)"));

  const detailOut = formatTicketDetail(openTicket, [inboxItem]);
  assert.ok(detailOut.includes("Status: open (displayStatus=needs_you, activity=running)"));
  assert.ok(detailOut.includes("Revision: 3"));
  assert.ok(detailOut.includes("Allowed actions: edit, send, pause, accept, cancel"));
  assert.ok(detailOut.includes("- [x] todo-111111 (completed) Step 1"));
  assert.ok(detailOut.includes("- [ ] todo-222222 (pending) Step 2"));
  assert.ok(detailOut.includes("- task-1 [running] npm test"));
  assert.ok(detailOut.includes("inb-1 [question]"));

  const listOut = formatTicketList([openTicket, draftTicket]);
  assert.ok(listOut.includes("ticket-a1b2c3\tneeds_you/running\trev=3\tBuild"));
  assert.equal(formatTicketList([]), "No tickets.");

  const inboxOut = formatInboxList([inboxItem]);
  assert.ok(inboxOut.includes("inb-1 [question] (ticket-a1b2c3): 1. Target port? [8080 | 3000]"));
  assert.equal(formatInboxList([]), "No pending inbox items.");
});

test("parseToolOverridesFlag parses Pi-style toggles and boolean assignments", () => {
  assert.equal(parseToolOverridesFlag(undefined, "--router-tools"), undefined);
  assert.equal(parseToolOverridesFlag([], "--router-tools"), undefined);
  assert.deepEqual(parseToolOverridesFlag("+powershell,-bash,+grep", "--worker-tools"), {
    powershell: true,
    bash: false,
    grep: true,
  });
  assert.deepEqual(
    parseToolOverridesFlag(
      ["+powershell", "-bash", "grep=on", "read=off", "write=1", "edit=0"],
      "--worker-tools",
    ),
    {
      powershell: true,
      bash: false,
      grep: true,
      read: false,
      write: true,
      edit: false,
    },
  );
  assert.deepEqual(parseToolOverridesFlag("read=true,ls=false,find=on", "--router-tools"), {
    read: true,
    ls: false,
    find: true,
  });
  assert.deepEqual(parseToolOverridesFlag(["+grep", "-grep,+ls"], "--router-tools"), {
    grep: false,
    ls: true,
  });
});

test("parseToolOverridesFlag rejects empty names and malformed tokens clearly", () => {
  for (const token of ["", "grep", "+", "-", "=on", "grep=", "grep=yes", "+grep=on"]) {
    assert.throws(
      () => parseToolOverridesFlag(token, "--router-tools"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.includes("--router-tools"), error.message);
        assert.ok(error.message.includes(`"${token}"`), error.message);
        return true;
      },
    );
  }
  assert.throws(() => parseToolOverridesFlag("+", "--worker-tools"), /tool name must not be empty/);
  assert.throws(
    () => parseToolOverridesFlag("+ls,,+grep", "--router-tools"),
    /Invalid --router-tools token ""/,
  );
});

test("parseToolsSettingsFlags combines tool overrides and codemode settings", () => {
  assert.equal(parseToolsSettingsFlags({}), undefined);
  assert.deepEqual(
    parseToolsSettingsFlags({
      routerTools: "+grep,-ls",
      workerTools: ["-bash", "+powershell,+grep"],
      codemodeMode: "only",
      codemodeInlineBudget: "0",
    }),
    {
      router: { grep: true, ls: false },
      worker: { bash: false, powershell: true, grep: true },
      codemode: { mode: "only", inlineBudget: 0 },
    },
  );
  assert.deepEqual(parseToolsSettingsFlags({ routerTools: "read=on" }), {
    router: { read: true },
  });
  assert.deepEqual(parseToolsSettingsFlags({ workerTools: "bash=off" }), {
    worker: { bash: false },
  });
  assert.deepEqual(parseToolsSettingsFlags({ codemodeMode: "on" }), {
    codemode: { mode: "on" },
  });
  assert.deepEqual(parseToolsSettingsFlags({ codemodeInlineBudget: "1200" }), {
    codemode: { inlineBudget: 1200 },
  });

  assert.throws(
    () => parseToolsSettingsFlags({ codemodeMode: "sometimes" }),
    /Invalid --codemode-mode/,
  );
  assert.throws(
    () => parseToolsSettingsFlags({ codemodeInlineBudget: "-1" }),
    /Invalid --codemode-inline-budget "-1": expected non-negative integer/,
  );
  assert.throws(
    () => parseToolsSettingsFlags({ workerTools: "bash=maybe" }),
    /Invalid --worker-tools token "bash=maybe"/,
  );
});

test("ConversationWatchRenderer streams live deltas without duplicating committed text", () => {
  const output: string[] = [];
  const renderer = new ConversationWatchRenderer((chunk) => output.push(chunk));

  renderer.onSnapshot({
    conversation: { id: 1 },
    entries: [
      { id: 1, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "hi" }] },
    ],
    docs: { "pi.live": {} },
  });

  renderer.onPatch({
    conversation: { id: 1 },
    entries: [
      { id: 1, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "hi" }] },
    ],
    docs: {
      "pi.live": {
        generation: {
          attempt: 1,
          message: { role: "assistant", content: [{ type: "text", text: "Hello " }] },
        },
      },
    },
  });

  renderer.onPatch({
    conversation: { id: 1 },
    entries: [
      { id: 1, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "hi" }] },
    ],
    docs: {
      "pi.live": {
        generation: {
          attempt: 1,
          message: { role: "assistant", content: [{ type: "text", text: "Hello world" }] },
        },
      },
    },
  });

  renderer.onPatch({
    conversation: { id: 1 },
    entries: [
      { id: 1, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "hi" }] },
      {
        id: 2,
        conversationId: 1,
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            content: [{ type: "text", text: "Hello world!" }],
          },
        ],
      },
    ],
    docs: { "pi.live": {} },
  });

  renderer.onEnd();

  const text = output.join("");
  assert.equal(text, "[user] hi\n[assistant] Hello world!\n");
});

test("CLI program registers all 4C management commands, subcommands, and options", () => {
  const program = createProgram({ EEVEE_HOME: "/tmp/eevee-cli-test" });
  const commands = program.commands.map((command) => command.name());
  for (const expected of ["auth", "models", "mcp", "config", "project"]) {
    assert.ok(commands.includes(expected), `missing command ${expected}`);
  }

  const authCmd = program.commands.find((c) => c.name() === "auth");
  assert.ok(authCmd);
  assert.deepEqual(authCmd.commands.map((c) => c.name()).sort(), ["login", "logout", "status"]);
  const authLogin = authCmd.commands.find((c) => c.name() === "login");
  assert.ok(authLogin?.options.some((o) => o.long === "--api-key"));
  assert.ok(authLogin?.options.some((o) => o.long === "--oauth"));

  const modelsCmd = program.commands.find((c) => c.name() === "models");
  assert.ok(modelsCmd);
  assert.deepEqual(modelsCmd.commands.map((c) => c.name()).sort(), [
    "list",
    "profiles",
    "refresh",
    "reload",
  ]);
  const profilesCmd = modelsCmd.commands.find((c) => c.name() === "profiles");
  assert.deepEqual(profilesCmd?.commands.map((c) => c.name()).sort(), ["get", "set"]);
  const modelsList = modelsCmd.commands.find((c) => c.name() === "list");
  assert.ok(modelsList?.options.some((o) => o.long === "--provider"));
  assert.ok(modelsList?.options.some((o) => o.long === "--available"));
  const modelsReload = modelsCmd.commands.find((c) => c.name() === "reload");
  assert.ok(modelsReload?.options.some((o) => o.long === "--json"));

  const mcpCmd = program.commands.find((c) => c.name() === "mcp");
  assert.ok(mcpCmd);
  assert.deepEqual(mcpCmd.commands.map((c) => c.name()).sort(), [
    "add",
    "list",
    "login",
    "logout",
    "logs",
    "reconnect",
    "remove",
    "set",
    "status",
  ]);
  const mcpAdd = mcpCmd.commands.find((c) => c.name() === "add");
  assert.ok(mcpAdd?.options.some((o) => o.long === "--command"));
  assert.ok(mcpAdd?.options.some((o) => o.long === "--args"));
  assert.ok(mcpAdd?.options.some((o) => o.long === "--url"));
  assert.ok(mcpAdd?.options.some((o) => o.long === "--exposure"));

  const configCmd = program.commands.find((c) => c.name() === "config");
  assert.ok(configCmd);
  assert.deepEqual(configCmd.commands.map((c) => c.name()).sort(), [
    "export",
    "get",
    "import",
    "set",
  ]);
  const configSet = configCmd.commands.find((c) => c.name() === "set");
  for (const flag of [
    "--max-active-workers",
    "--background-after-ms",
    "--router-context-tokens",
    "--idle-hibernate-ms",
    "--router-model",
    "--worker-model",
    "--dreamer-model",
    "--router-tools",
    "--worker-tools",
    "--codemode-mode",
    "--codemode-inline-budget",
  ]) {
    assert.ok(
      configSet?.options.some((o) => o.long === flag),
      `missing config set flag ${flag}`,
    );
  }

  const projectCmd = program.commands.find((c) => c.name() === "project");
  assert.ok(projectCmd);
  assert.deepEqual(projectCmd.commands.map((c) => c.name()).sort(), [
    "create",
    "list",
    "memory",
    "remove",
    "update",
    "usage",
  ]);
  const projectUpdate = projectCmd.commands.find((c) => c.name() === "update");
  for (const flag of [
    "--router-tools",
    "--worker-tools",
    "--codemode-mode",
    "--codemode-inline-budget",
    "--clear-tools",
  ]) {
    assert.ok(
      projectUpdate?.options.some((o) => o.long === flag),
      `missing project update flag ${flag}`,
    );
  }
  const projectMemory = projectCmd.commands.find((c) => c.name() === "memory");
  assert.deepEqual(projectMemory?.commands.map((c) => c.name()).sort(), ["get", "set"]);
});

test("CLI 4C formatters render readable output and validate incompatible flags", async () => {
  const program = createProgram({ EEVEE_HOME: "/tmp/eevee-cli-test" });
  program.exitOverride();

  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "auth",
      "login",
      "anthropic",
      "--api-key",
      "k",
      "--oauth",
    ]),
    /Cannot combine --api-key and --oauth/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "mcp", "add", "docs"]),
    /Specify exactly one of --command or --url/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "mcp",
      "add",
      "docs",
      "--command",
      "x",
      "--exposure",
      "bad",
    ]),
    /Invalid --exposure/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "config", "set"]),
    /Specify at least one setting/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "project", "update", "demo"]),
    /Specify at least one field/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "project", "memory", "set", "demo", "hi", "--clear"]),
    /Specify only one/,
  );

  assert.ok(
    formatProviders({
      providers: [
        {
          id: "anthropic",
          name: "Anthropic",
          authMethods: { apiKey: true, apiKeyLogin: true, oauth: true },
          configured: true,
          authType: "oauth",
          authSource: "OAuth",
          modelCount: 5,
        },
      ],
    }).includes("anthropic\tAnthropic\t-\tconfigured (oauth: OAuth)"),
  );
  assert.ok(
    formatModels({
      models: [
        {
          provider: "anthropic",
          id: "claude",
          name: "Claude",
          api: "anthropic-messages",
          reasoning: true,
          contextWindow: 200_000,
          maxTokens: 8_192,
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          available: true,
        },
      ],
    }).includes("anthropic/claude"),
  );
  assert.equal(formatRefreshModels({ refreshed: true, errors: {} }), "Refreshed models.");
  assert.ok(
    formatModelProfiles({
      profiles: [
        {
          id: "fast",
          model: { provider: "mock", modelId: "m1" },
          description: "Quick tasks",
        },
      ],
      notes: "Use fast by default.",
    }).includes("fast\tmock/m1\tQuick tasks"),
  );
  assert.ok(
    formatMcpState({
      servers: { docs: { command: "docs" } },
      status: [{ name: "docs", status: "connected", enabled: true, toolCount: 2 }],
    }).includes("docs\tconnected\ttools=2"),
  );
  assert.ok(formatSettings({ maxActiveWorkers: 4 }).includes('"maxActiveWorkers": 4'));
  assert.ok(
    formatProjectUsage({
      projectId: "demo",
      usage: {
        models: {
          "mock/m1": {
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 15,
            cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
          },
        },
        tools: {},
      },
    }).includes("mock/m1: totalTokens=15"),
  );
});

test("project update rejects every tool setting combined with --clear-tools", async () => {
  const toolFlags = [
    ["--router-tools", "+grep"],
    ["--worker-tools", "-bash"],
    ["--codemode-mode", "on"],
    ["--codemode-inline-budget", "100"],
  ];
  for (const flags of toolFlags) {
    const program = createProgram({ EEVEE_HOME: "/tmp/eevee-cli-test" });
    program.exitOverride();
    await assert.rejects(
      program.parseAsync(["node", "eevee", "project", "update", "demo", "--clear-tools", ...flags]),
      /Cannot combine tool override flags with --clear-tools/,
    );
  }
});

test("CLI validates task list, read, and watch flags cleanly", async () => {
  const program = createProgram({ EEVEE_HOME: "/tmp/eevee-cli-test" });
  program.exitOverride();

  await assert.rejects(
    program.parseAsync(["node", "eevee", "task", "list", "demo", "bad-ticket"]),
    /Invalid ticket/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "task", "list", "demo", "--status", "paused"]),
    /Invalid --status/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "task", "list", "demo", "--limit", "0"]),
    /Invalid --limit/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "task", "list", "demo", "--limit", "-3"]),
    /Invalid --limit/,
  );

  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "task",
      "read",
      "demo",
      "ticket-a1b2c3",
      "task-1",
      "--end-byte",
      "-1",
    ]),
    /Invalid --end-byte/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "task",
      "read",
      "demo",
      "ticket-a1b2c3",
      "task-1",
      "--filter",
      "",
    ]),
    /Invalid --filter/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "task",
      "read",
      "demo",
      "ticket-a1b2c3",
      "task-1",
      "--filter",
      "/[unclosed/",
    ]),
    /Invalid filter regular expression/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "task",
      "read",
      "demo",
      "ticket-a1b2c3",
      "task-1",
      "--context",
      "1",
    ]),
    /--context requires --filter/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "task",
      "read",
      "demo",
      "ticket-a1b2c3",
      "task-1",
      "--filter",
      "err",
      "--context",
      "-1",
    ]),
    /Invalid --context/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "task",
      "read",
      "demo",
      "ticket-a1b2c3",
      "task-1",
      "--filter",
      "err",
      "--context",
      "6",
    ]),
    /Invalid --context/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "task",
      "read",
      "demo",
      "ticket-a1b2c3",
      "task-1",
      "--filter",
      "err",
      "--context",
      "1.5",
    ]),
    /Invalid --context/,
  );

  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "task",
      "watch",
      "demo",
      "ticket-a1b2c3",
      "task-1",
      "--mode",
      "middle",
    ]),
    /Invalid --mode/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "task",
      "watch",
      "demo",
      "ticket-a1b2c3",
      "task-1",
      "--since-bytes",
      "-5",
    ]),
    /Invalid --since-bytes/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "task",
      "watch",
      "demo",
      "ticket-a1b2c3",
      "task-1",
      "--context",
      "2",
    ]),
    /--context requires --filter/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "task",
      "watch",
      "demo",
      "ticket-a1b2c3",
      "task-1",
      "--filter",
      "err",
      "--context",
      "6",
    ]),
    /Invalid --context/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "task",
      "watch",
      "demo",
      "ticket-a1b2c3",
      "task-1",
      "--filter",
      "/[bad/",
    ]),
    /Invalid filter regular expression/,
  );
});

test("formatTaskOutput and formatTaskList format task metadata and filters", () => {
  const richOutput = formatTaskOutput("ticket-b2b2b2", {
    task: {
      id: "task-3",
      command: "npm test",
      status: "cancelled",
      cancelReason: "user",
      logTruncated: true,
      logError: "disk full",
      startedAt: 100,
      endedAt: 200,
    },
    output: {
      text: "5: ERR: boom\n",
      totalBytes: 4096,
      truncated: true,
      fromByte: 0,
      endByte: 4096,
      matchedLines: 1,
      totalMatchedLines: 4,
      scanTruncated: true,
    },
  });
  assert.ok(
    richOutput.includes("Ticket ticket-b2b2b2 task task-3 [cancelled] (reason user) — npm test"),
  );
  assert.ok(
    richOutput.includes(
      "Bytes 0..4096 of 4096 (truncated) | Matches: 1 of 4 line(s), scan truncated",
    ),
  );
  assert.ok(
    richOutput.includes(
      "Warnings: log truncated (output exceeded log size limit); log error: disk full",
    ),
  );
  assert.ok(richOutput.includes("5: ERR: boom"));

  assert.equal(formatTaskList([]), "No tasks.");

  const projectTasks = [
    {
      ticketId: "ticket-b2b2b2",
      id: "task-1",
      command: "watch logs",
      status: "queued" as const,
      startedAt: 200,
    },
    {
      ticketId: "ticket-a1a1a1",
      id: "task-2",
      command: "npm run dev",
      status: "running" as const,
      startedAt: 300,
    },
    {
      ticketId: "ticket-a1a1a1",
      id: "task-1",
      command: "echo done",
      status: "completed" as const,
      exitCode: 0,
      startedAt: 100,
      endedAt: 150,
    },
    {
      ticketId: "ticket-b2b2b2",
      id: "task-2",
      command: "sleep 60",
      status: "cancelled" as const,
      cancelReason: "user" as const,
      startedAt: 400,
      endedAt: 420,
    },
  ];

  const projectTable = formatTaskList(projectTasks, { showTicket: true });
  assert.ok(projectTable.includes("ticket-b2b2b2\ttask-1\tqueued\twatch logs"));
  assert.ok(projectTable.includes("ticket-a1a1a1\ttask-2\trunning\tnpm run dev"));
  assert.ok(projectTable.includes("ticket-a1a1a1\ttask-1\tcompleted (exit 0)\techo done"));
  assert.ok(projectTable.includes("ticket-b2b2b2\ttask-2\tcancelled (reason user)\tsleep 60"));

  const singleTicketTable = formatTaskList(
    [
      {
        id: "task-1",
        command: "echo done",
        status: "completed",
        exitCode: 0,
        startedAt: 100,
        endedAt: 150,
      },
      { id: "task-2", command: "npm run dev", status: "running", startedAt: 300 },
    ],
    { showTicket: false },
  );
  assert.equal(
    singleTicketTable,
    "task-1\tcompleted (exit 0)\techo done\ntask-2\trunning\tnpm run dev",
  );
});

test("TaskWatchRenderer streams raw and filtered chunks with context and status transitions", () => {
  const rawChunks: string[] = [];
  const raw = new TaskWatchRenderer((chunk) => rawChunks.push(chunk), {
    ticketId: "ticket-a1a1a1",
  });
  raw.onSnapshot(
    { id: "task-1", command: "echo hi", status: "queued", startedAt: 1 },
    { text: "hello ", totalBytes: 6, truncated: false, fromByte: 0, endByte: 6 },
  );
  raw.onStatus({ id: "task-1", command: "echo hi", status: "running", startedAt: 1 });
  raw.onChunk("world");
  raw.onStatus({
    id: "task-1",
    command: "echo hi",
    status: "completed",
    exitCode: 0,
    logTruncated: true,
    startedAt: 1,
    endedAt: 2,
  });
  raw.onEnd({ type: "end", reason: "completed" });
  assert.equal(
    rawChunks.join(""),
    [
      "Ticket ticket-a1a1a1 task task-1 [queued] — echo hi",
      "hello ",
      "[status] queued -> running",
      "world",
      "[status] running -> completed (exit 0)",
      "Warning: log truncated (output exceeded log size limit)",
      "[end] completed",
      "",
    ].join("\n"),
  );

  const filteredChunks: string[] = [];
  const filtered = new TaskWatchRenderer((chunk) => filteredChunks.push(chunk), {
    ticketId: "ticket-a1a1a1",
    filter: "/err|warn/i",
    contextLines: 1,
  });
  filtered.onSnapshot(
    { id: "task-2", command: "run", status: "running", startedAt: 1 },
    { text: "a\nb\nERR", totalBytes: 7, truncated: false, fromByte: 0, endByte: 7 },
  );
  filtered.onChunk(": one\r\nc\nd\ne\nWARN: two");
  filtered.onStatus({
    id: "task-2",
    command: "run",
    status: "cancelled",
    cancelReason: "user",
    startedAt: 1,
    endedAt: 2,
  });
  filtered.onEnd({ type: "end", reason: "completed" });
  assert.equal(
    filteredChunks.join(""),
    [
      "Ticket ticket-a1a1a1 task task-2 [running] — run",
      "2- b",
      "3: ERR: one",
      "4- c",
      "--",
      "6- e",
      "7: WARN: two",
      "[status] running -> cancelled (reason user)",
      "[end] completed",
      "",
    ].join("\n"),
  );

  const zeroContextChunks: string[] = [];
  const zeroContext = new TaskWatchRenderer((chunk) => zeroContextChunks.push(chunk), {
    ticketId: "ticket-a1a1a1",
    filter: "hit",
    contextLines: 0,
  });
  zeroContext.onSnapshot(
    { id: "task-3", command: "run", status: "completed", exitCode: 0, startedAt: 1, endedAt: 2 },
    { text: "hit 1\nmiss\nhit 2\n", totalBytes: 16, truncated: false, fromByte: 0, endByte: 16 },
  );
  zeroContext.onEnd({ type: "end", reason: "terminal" });
  assert.equal(
    zeroContextChunks.join(""),
    [
      "Ticket ticket-a1a1a1 task task-3 [completed] (exit 0) — run",
      "1: hit 1",
      "3: hit 2",
      "[end] terminal",
      "",
    ].join("\n"),
  );
});

test("CLI program registers provider management subcommands and options", () => {
  const program = createProgram({ EEVEE_HOME: "/tmp/eevee-cli-test" });
  const providerCmd = program.commands.find((c) => c.name() === "provider");
  assert.ok(providerCmd);
  assert.deepEqual(providerCmd.commands.map((c) => c.name()).sort(), [
    "add",
    "list",
    "probe",
    "remove",
    "show",
    "test",
    "update",
  ]);

  const listCmd = providerCmd.commands.find((c) => c.name() === "list");
  assert.ok(listCmd);
  assert.ok(listCmd.options.some((o) => o.long === "--catalog"));
  assert.ok(listCmd.options.some((o) => o.long === "--json"));

  const showCmd = providerCmd.commands.find((c) => c.name() === "show");
  assert.ok(showCmd);
  assert.equal(showCmd.registeredArguments.length, 1);
  assert.ok(showCmd.options.some((o) => o.long === "--json"));

  const addCmd = providerCmd.commands.find((c) => c.name() === "add");
  assert.ok(addCmd);
  assert.equal(addCmd.registeredArguments.length, 1);
  for (const flag of [
    "--name",
    "--api",
    "--base-url",
    "--api-key",
    "--auth-header",
    "--header",
    "--probe-import",
    "--json",
  ]) {
    assert.ok(
      addCmd.options.some((o) => o.long === flag),
      `missing provider add flag ${flag}`,
    );
  }

  const updateCmd = providerCmd.commands.find((c) => c.name() === "update");
  assert.ok(updateCmd);
  assert.equal(updateCmd.registeredArguments.length, 1);
  for (const flag of [
    "--name",
    "--api",
    "--base-url",
    "--api-key",
    "--auth-header",
    "--no-auth-header",
    "--header",
    "--json",
  ]) {
    assert.ok(
      updateCmd.options.some((o) => o.long === flag),
      `missing provider update flag ${flag}`,
    );
  }

  const removeCmd = providerCmd.commands.find((c) => c.name() === "remove");
  assert.ok(removeCmd);
  assert.equal(removeCmd.registeredArguments.length, 1);
  assert.ok(removeCmd.options.some((o) => o.long === "--json"));

  const probeCmd = providerCmd.commands.find((c) => c.name() === "probe");
  assert.ok(probeCmd);
  assert.equal(probeCmd.registeredArguments.length, 1);
  for (const flag of ["--base-url", "--api", "--api-key", "--import", "--json"]) {
    assert.ok(
      probeCmd.options.some((o) => o.long === flag),
      `missing provider probe flag ${flag}`,
    );
  }

  const testCmd = providerCmd.commands.find((c) => c.name() === "test");
  assert.ok(testCmd);
  assert.equal(testCmd.registeredArguments.length, 2);
  for (const flag of ["--thinking", "--tools", "--timeout", "--json"]) {
    assert.ok(
      testCmd.options.some((o) => o.long === flag),
      `missing provider test flag ${flag}`,
    );
  }
});

test("CLI validates provider subcommand flags cleanly", async () => {
  const program = createProgram({ EEVEE_HOME: "/tmp/eevee-cli-test" });
  program.exitOverride();

  await assert.rejects(
    program.parseAsync(["node", "eevee", "provider", "add", "   "]),
    /Invalid providerId/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "provider", "add", "custom", "--header", "BADHEADER"]),
    /Invalid --header/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "provider", "update", "custom"]),
    /Specify at least one field to update/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "provider", "update", "custom", "--header", "=value"]),
    /Invalid --header/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "provider", "test", "custom", "   "]),
    /Invalid modelId/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "provider",
      "test",
      "custom",
      "m1",
      "--thinking",
      "ultra",
    ]),
    /Invalid --thinking/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "provider", "test", "custom", "m1", "--timeout", "999"]),
    /Invalid --timeout "999": expected integer 1000\.\.60000/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "provider", "test", "custom", "m1", "--timeout", "60001"]),
    /Invalid --timeout "60001": expected integer 1000\.\.60000/,
  );
});

test("CLI provider and reload formatters render catalog, detail, probe, smoke test, and diagnostics", () => {
  const providersOut = formatProviders({
    providers: [
      {
        id: "openai",
        name: "OpenAI",
        kind: "builtin",
        hasConfigOverride: true,
        api: "openai-responses",
        authMethods: { apiKey: true, apiKeyLogin: false, oauth: true },
        configured: true,
        authType: "api_key",
        authSource: "$OPENAI_API_KEY",
        authPreview: "sk-...99",
        modelCount: 10,
        customModelCount: 1,
        overrideCount: 2,
      },
    ],
    diagnostics: [
      { path: "providers.broken.baseUrl", message: "must be a valid URL", line: 12, column: 7 },
    ],
  });
  assert.ok(
    providersOut.includes(
      "openai\tOpenAI\tbuiltin+override\tconfigured (api_key: $OPENAI_API_KEY)",
    ),
  );
  assert.ok(providersOut.includes("custom=1\toverrides=2\tauth=sk-...99"));
  assert.ok(providersOut.includes("models.json diagnostics:"));
  assert.ok(providersOut.includes("- providers.broken.baseUrl:12:7: must be a valid URL"));

  const catalogOut = formatProviderCatalog({
    supportedApis: ["openai-responses", "openai-completions", "anthropic-messages"],
    compatSchemas: {},
    providers: [
      {
        id: "openai",
        name: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        apis: ["openai-responses"],
        modelCount: 12,
        configured: true,
        hasConfigOverride: true,
        authMethods: { apiKey: true, apiKeyLogin: false, oauth: false },
      },
    ],
  });
  assert.ok(
    catalogOut.includes("Supported APIs: openai-responses, openai-completions, anthropic-messages"),
  );
  assert.ok(
    catalogOut.includes(
      "openai\tOpenAI\tapis=[openai-responses]\turl=https://api.openai.com/v1\tmodels=12\tconfigured\toverride\tmethods=[api_key]",
    ),
  );
  assert.ok(
    formatProviderCatalog({
      supportedApis: ["openai-completions"],
      compatSchemas: {},
      providers: [],
    }).includes("No builtin providers."),
  );

  const thinkingRule = { enabled: true };
  const detailOut = formatProviderDetail({
    id: "vllm",
    name: "Local vLLM",
    kind: "custom",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:8000/v1/v1",
    authMethods: { apiKey: true, apiKeyLogin: false, oauth: false },
    configured: true,
    authType: "api_key",
    authSource: "$VLLM_KEY",
    authPreview: "sk-...12",
    modelCount: 1,
    customModelCount: 1,
    connectionNote: {
      text: "Requests target http://127.0.0.1:8000/v1/v1/chat/completions",
      warning: true,
    },
    config: {
      authHeader: true,
      hasApiKey: true,
      apiKeyRef: "$VLLM_KEY",
      headers: { "X-Team": "core" },
    },
    models: [
      {
        provider: "vllm",
        id: "qwen-32b",
        name: "Qwen 32B",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:8000/v1/v1",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 32_768,
        maxTokens: 4_096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        available: true,
        isCustom: true,
        isBuiltin: false,
        hasOverride: false,
        supportedThinkingLevels: ["off", "low", "high"],
        thinkingLevels: {
          off: thinkingRule,
          minimal: { enabled: false },
          low: thinkingRule,
          medium: { enabled: false },
          high: thinkingRule,
          xhigh: { enabled: false },
          max: { enabled: false },
        },
      },
    ],
  });
  assert.ok(detailOut.includes("vllm\tLocal vLLM\tcustom\tconfigured (api_key: $VLLM_KEY)"));
  assert.ok(
    detailOut.includes(
      "Connection: Requests target http://127.0.0.1:8000/v1/v1/chat/completions (warning: possible doubled /v1 — check the base URL)",
    ),
  );
  assert.ok(
    detailOut.includes(
      "Config: authHeader=true apiKey=set apiKeyRef=$VLLM_KEY headers=[X-Team=core]",
    ),
  );
  assert.ok(
    detailOut.includes(
      "- qwen-32b\tQwen 32B\topenai-completions\treasoning=true\tctx=32768\tmax=4096\tavailable=true\tthinking=[off,low,high]\tinput=[text,image]\tcustom",
    ),
  );

  const probeOkOut = formatProbeResult({
    ok: true,
    catalogUrl: "http://127.0.0.1:8000/v1/v1/models",
    connectionNote: {
      text: "Probing http://127.0.0.1:8000/v1/v1/models",
      warning: true,
    },
    truncated: true,
    models: [
      { id: "existing-model", exists: true },
      {
        id: "new-model",
        name: "New Model",
        contextWindow: 64_000,
        maxTokens: 8_192,
        input: ["text"],
        reasoning: true,
        exists: false,
      },
    ],
  });
  assert.ok(probeOkOut.includes("Probe succeeded: 2 model(s) discovered, 1 new, truncated"));
  assert.ok(probeOkOut.includes("Catalog URL: http://127.0.0.1:8000/v1/v1/models"));
  assert.ok(
    probeOkOut.includes(
      "Connection: Probing http://127.0.0.1:8000/v1/v1/models (warning: possible doubled /v1 — check the base URL)",
    ),
  );
  assert.ok(probeOkOut.includes("- existing-model\texists"));
  assert.ok(
    probeOkOut.includes(
      "- new-model\tNew Model\tctx=64000\tmax=8192\tinput=[text]\treasoning=true\tnew",
    ),
  );

  const probeErrOut = formatProbeResult({
    ok: false,
    catalogUrl: "http://127.0.0.1:8000/v1/models",
    truncated: false,
    models: [],
    error: "ECONNREFUSED",
  });
  assert.ok(probeErrOut.includes("Probe failed: ECONNREFUSED"));

  const smokeOkOut = formatSmokeTestResult({
    ok: true,
    ttftMs: 120,
    totalMs: 450,
    sawReasoning: true,
    sawToolCall: true,
    usage: { input: 10, output: 20, totalTokens: 30 },
    replyPreview: "pong",
  });
  assert.equal(
    smokeOkOut,
    [
      "Smoke test passed (total=450ms, ttft=120ms, reasoning=yes, toolCall=yes, tokens in=10 out=20 total=30)",
      "Reply: pong",
    ].join("\n"),
  );

  const smokeFailOut = formatSmokeTestResult({
    ok: false,
    totalMs: 1000,
    sawReasoning: false,
    sawToolCall: false,
    replyPreview: "",
    error: "401 Unauthorized",
  });
  assert.equal(
    smokeFailOut,
    ["Smoke test failed (total=1000ms, reasoning=no, toolCall=no)", "Error: 401 Unauthorized"].join(
      "\n",
    ),
  );

  const reloadOkOut = formatReloadModels({
    reloaded: true,
    providerCount: 15,
    modelCount: 120,
    diagnostics: [],
  });
  assert.equal(reloadOkOut, "Reloaded models.json: 15 provider(s), 120 model(s)");

  const reloadDiagOut = formatReloadModels({
    reloaded: true,
    providerCount: 14,
    modelCount: 110,
    diagnostics: [
      { path: "models.json", message: "invalid JSON", line: 4 },
      { path: "providers.custom.api", message: "unsupported api" },
    ],
  });
  assert.equal(
    reloadDiagOut,
    [
      "Reloaded models.json: 14 provider(s), 110 model(s)",
      "",
      "models.json diagnostics:",
      "- models.json:4: invalid JSON",
      "- providers.custom.api: unsupported api",
    ].join("\n"),
  );
});

test("CLI registers skills and upgraded MCP subcommands and options", () => {
  const program = createProgram({ EEVEE_HOME: "/tmp/eevee-cli-test" });

  const skillsCmd = program.commands.find((c) => c.name() === "skills");
  assert.ok(skillsCmd);
  assert.deepEqual(skillsCmd.commands.map((c) => c.name()).sort(), [
    "clear-policy",
    "list",
    "set-policy",
  ]);

  const skillsList = skillsCmd.commands.find((c) => c.name() === "list");
  assert.ok(skillsList?.options.some((o) => o.long === "--project"));
  assert.ok(skillsList?.options.some((o) => o.long === "--json"));

  const skillsSetPolicy = skillsCmd.commands.find((c) => c.name() === "set-policy");
  assert.equal(skillsSetPolicy?.registeredArguments.length, 2);
  assert.ok(skillsSetPolicy?.options.some((o) => o.long === "--project"));
  assert.ok(skillsSetPolicy?.options.some((o) => o.long === "--json"));

  const skillsClearPolicy = skillsCmd.commands.find((c) => c.name() === "clear-policy");
  assert.ok(skillsClearPolicy?.options.some((o) => o.long === "--project"));
  assert.ok(skillsClearPolicy?.options.some((o) => o.long === "--json"));

  const mcpCmd = program.commands.find((c) => c.name() === "mcp");
  assert.ok(mcpCmd);
  const mcpSubcommands: readonly Command[] = mcpCmd.commands;

  for (const name of ["status", "list"]) {
    const cmd = mcpSubcommands.find((c) => c.name() === name);
    assert.ok(cmd, `missing mcp subcommand ${name}`);
    assert.ok(
      cmd.options.some((o) => o.long === "--project"),
      `missing --project on ${name}`,
    );
    assert.ok(
      cmd.options.some((o) => o.long === "--logs"),
      `missing --logs on ${name}`,
    );
    assert.ok(
      cmd.options.some((o) => o.long === "--json"),
      `missing --json on ${name}`,
    );
  }

  for (const name of ["set", "remove", "reconnect"]) {
    const cmd = mcpSubcommands.find((c) => c.name() === name);
    assert.ok(cmd, `missing mcp subcommand ${name}`);
    assert.ok(
      cmd.options.some((o) => o.long === "--project"),
      `missing --project on ${name}`,
    );
  }

  const mcpAdd = mcpCmd.commands.find((c) => c.name() === "add");
  assert.ok(mcpAdd);
  for (const flag of [
    "--project",
    "--router",
    "--no-router",
    "--worker",
    "--no-worker",
    "--disabled",
    "--no-disabled",
    "--replace",
  ]) {
    assert.ok(
      mcpAdd.options.some((o) => o.long === flag),
      `missing mcp add flag ${flag}`,
    );
  }
  const exposureOpt = mcpAdd.options.find((o) => o.long === "--exposure");
  assert.ok(exposureOpt?.description.includes("codemode"));

  const mcpLogs = mcpCmd.commands.find((c) => c.name() === "logs");
  assert.equal(mcpLogs?.registeredArguments.length, 1);
  assert.ok(mcpLogs?.options.some((o) => o.long === "--project"));
  assert.ok(mcpLogs?.options.some((o) => o.long === "--json"));

  const mcpLogin = mcpCmd.commands.find((c) => c.name() === "login");
  assert.equal(mcpLogin?.registeredArguments.length, 1);
  assert.ok(mcpLogin?.options.some((o) => o.long === "--project"));
  assert.ok(mcpLogin?.options.some((o) => o.long === "--json"));

  const mcpLogout = mcpCmd.commands.find((c) => c.name() === "logout");
  assert.equal(mcpLogout?.registeredArguments.length, 1);
  assert.ok(mcpLogout?.options.some((o) => o.long === "--project"));
  assert.ok(mcpLogout?.options.some((o) => o.long === "--json"));
});

test("CLI validates skills and upgraded MCP arguments and flags cleanly", async () => {
  const program = createProgram({ EEVEE_HOME: "/tmp/eevee-cli-test" });
  program.exitOverride();

  await assert.rejects(
    program.parseAsync(["node", "eevee", "skills", "list", "--project", "../bad"]),
    /Invalid --project/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "skills", "set-policy", "   ", "model"]),
    /Invalid skillName/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "skills", "set-policy", "my-skill", "always"]),
    /Invalid mode "always": expected model, user, disabled, or reset/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "skills", "clear-policy", "--project", "bad/id"]),
    /Invalid --project/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "mcp", "add", "docs", "--project", "demo"]),
    /Specify --command, --url, or at least one override flag/,
  );
  await assert.rejects(
    program.parseAsync([
      "node",
      "eevee",
      "mcp",
      "add",
      "docs",
      "--project",
      "demo",
      "--command",
      "npx",
      "--url",
      "https://example.com/mcp",
    ]),
    /Cannot combine --command and --url/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "mcp", "logs", "   "]),
    /Invalid server name/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "mcp", "login", "   "]),
    /Invalid server name/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "mcp", "login", "docs", "--project", "../bad"]),
    /Invalid --project/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "mcp", "logout", "   "]),
    /Invalid server name/,
  );
  await assert.rejects(
    program.parseAsync(["node", "eevee", "mcp", "logout", "docs", "--project", "../bad"]),
    /Invalid --project/,
  );
});

test("formatSkillsList, formatProjectMcpState, formatMcpLogs, and updated formatMcpStatus render complete details", () => {
  assert.equal(
    formatSkillsList({ skills: [], diagnostics: [], globalPolicy: {} }),
    "No skills discovered.",
  );

  const skillsText = formatSkillsList({
    skills: [
      {
        name: "shared-skill",
        description: "Shared\nskill",
        path: "/home/user/.agents/skills/shared-skill/SKILL.md",
        baseDir: "/home/user/.agents/skills/shared-skill",
        source: "global",
        disableModelInvocation: false,
        defaultMode: "model",
        effectiveMode: "disabled",
        globalOverride: "disabled",
      },
      {
        name: "ws-skill",
        description: "Workspace skill",
        path: "/ws/.agents/skills/ws-skill/SKILL.md",
        baseDir: "/ws/.agents/skills/ws-skill",
        source: "workspace",
        workspace: "/ws",
        disableModelInvocation: true,
        defaultMode: "user",
        effectiveMode: "model",
        globalOverride: "disabled",
        projectOverride: "model",
      },
    ],
    diagnostics: [
      {
        type: "collision",
        message: "Duplicate skill name",
        path: "/ws/.agents/skills/dup/SKILL.md",
        skillName: "shared-skill",
      },
      {
        type: "error",
        message: "Missing description",
        path: "/ws/.agents/skills/broken/SKILL.md",
      },
    ],
    globalPolicy: { "shared-skill": "disabled" },
    projectPolicy: { "ws-skill": "model" },
  });
  assert.ok(
    skillsText.includes(
      "shared-skill\tglobal\tmode=disabled (global override, default=model)\tShared skill\t/home/user/.agents/skills/shared-skill/SKILL.md",
    ),
  );
  assert.ok(
    skillsText.includes(
      "ws-skill\tworkspace\tmode=model (project override, default=user, global=disabled)\tWorkspace skill\t/ws/.agents/skills/ws-skill/SKILL.md",
    ),
  );
  assert.ok(skillsText.includes("Skill diagnostics:"));
  assert.ok(
    skillsText.includes(
      "- [collision] (shared-skill) /ws/.agents/skills/dup/SKILL.md: Duplicate skill name",
    ),
  );
  assert.ok(
    skillsText.includes("- [error] /ws/.agents/skills/broken/SKILL.md: Missing description"),
  );

  const statusText = formatMcpStatus(
    [
      {
        name: "docs",
        status: "connected",
        enabled: true,
        toolCount: 4,
        transport: "http",
        exposure: "codemode",
        roles: { router: true, worker: false },
        hasResources: true,
        scope: "override",
        recentLogs: ["[info] initialized"],
      },
      {
        name: "oauth-srv",
        status: "auth_required",
        enabled: true,
        toolCount: 0,
        transport: "http",
        exposure: "direct",
        roles: { router: true, worker: true },
        hasResources: false,
        authRequired: true,
        scope: "global",
      },
      {
        name: "degraded-auth",
        status: "disconnected",
        enabled: true,
        toolCount: 0,
        authRequired: true,
        error: "token expired",
      },
      {
        name: "off-srv",
        status: "disabled",
        enabled: false,
        toolCount: 0,
      },
    ],
    { showLogs: true },
  );
  assert.ok(
    statusText.includes(
      "docs\tconnected\ttools=4\ttransport=http\texposure=codemode\troles=router\tresources\tscope=override",
    ),
  );
  assert.ok(statusText.includes("  logs:\n    [info] initialized"));
  assert.ok(
    statusText.includes(
      "oauth-srv\tauth_required\ttools=0\ttransport=http\texposure=direct\troles=router,worker\tscope=global",
    ),
  );
  assert.ok(
    statusText.includes("degraded-auth\tdisconnected\ttools=0\tauth_required\terror=token expired"),
  );
  assert.ok(statusText.includes("off-srv\tdisabled\ttools=0"));
  assert.ok(statusText.includes("  logs: (none)"));

  const projectMcpText = formatProjectMcpState(
    {
      globalServers: {
        shared: { command: "shared" },
        base: { command: "base" },
      },
      projectServers: {
        shared: { enabled: false },
        local: { command: "local" },
      },
      effectiveServers: {
        shared: { command: "shared", enabled: false },
        base: { command: "base" },
        local: { command: "local" },
      },
      status: [
        { name: "shared", status: "disabled", enabled: false, toolCount: 0 },
        { name: "base", status: "connected", enabled: true, toolCount: 1 },
        { name: "local", status: "connected", enabled: true, toolCount: 2, scope: "project" },
      ],
    },
    {
      logs: new Map([
        ["local", { server: "local", lines: ["started"], logPath: "/tmp/proj/mcp.log" }],
      ]),
    },
  );
  assert.ok(projectMcpText.includes("shared\tdisabled\ttools=0\tscope=override"));
  assert.ok(projectMcpText.includes("base\tconnected\ttools=1\tscope=global"));
  assert.ok(projectMcpText.includes("local\tconnected\ttools=2\tscope=project"));
  assert.ok(projectMcpText.includes("  logs (/tmp/proj/mcp.log):\n    started"));

  assert.equal(
    formatMcpLogs({ server: "docs", lines: [], logPath: "/tmp/mcp.log" }),
    "MCP logs for docs (/tmp/mcp.log):\nNo log entries.",
  );
  assert.equal(
    formatMcpLogs({ server: "docs", lines: ["line 1", "line 2"] }),
    "MCP logs for docs:\nline 1\nline 2",
  );
});

async function readHttpJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function writeHttpJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function runCliSubprocess(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  const cliEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--conditions=eevee-source", cliEntry, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

test("skills and MCP CLI commands dispatch expected API requests and handle OAuth outcomes", async () => {
  const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
  let globalPolicy: Record<string, "model" | "user" | "disabled"> = { existing: "user" };
  let projectPolicy: Record<string, "model" | "user" | "disabled"> | undefined = {
    "proj-skill": "disabled",
  };
  let globalMcpServers: Record<string, Record<string, unknown>> = {};
  let projectMcpServers: Record<string, Record<string, unknown>> = {};
  let oauthMode: "complete" | "error" | "hang" = "complete";

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    assert.ok(rawUrl.startsWith("/api/"), `expected /api/ prefix, got ${rawUrl}`);
    const url = rawUrl.slice(4);

    if (method === "GET" && url === "/skills") {
      calls.push({ method, url });
      writeHttpJson(res, 200, {
        skills: [
          {
            name: "existing",
            description: "Global skill",
            path: "/home/.agents/skills/existing/SKILL.md",
            baseDir: "/home/.agents/skills/existing",
            source: "global",
            disableModelInvocation: false,
            defaultMode: "model",
            effectiveMode: globalPolicy.existing ?? "model",
            ...(globalPolicy.existing === undefined
              ? {}
              : { globalOverride: globalPolicy.existing }),
          },
        ],
        diagnostics: [],
        globalPolicy,
      });
      return;
    }
    if (method === "PUT" && url === "/skills/policy") {
      const body = await readHttpJson(req);
      calls.push({ method, url, body });
      globalPolicy =
        body.policy === null ? {} : (body.policy as Record<string, "model" | "user" | "disabled">);
      writeHttpJson(res, 200, { skills: [], diagnostics: [], globalPolicy });
      return;
    }
    if (method === "GET" && url === "/projects/demo/skills") {
      calls.push({ method, url });
      writeHttpJson(res, 200, {
        skills: [],
        diagnostics: [],
        globalPolicy,
        ...(projectPolicy === undefined ? {} : { projectPolicy }),
      });
      return;
    }
    if (method === "PUT" && url === "/projects/demo/skills/policy") {
      const body = await readHttpJson(req);
      calls.push({ method, url, body });
      projectPolicy =
        body.policy === null
          ? undefined
          : (body.policy as Record<string, "model" | "user" | "disabled">);
      writeHttpJson(res, 200, {
        skills: [],
        diagnostics: [],
        globalPolicy,
        ...(projectPolicy === undefined ? {} : { projectPolicy }),
      });
      return;
    }
    if (method === "GET" && url === "/projects/demo/mcp") {
      calls.push({ method, url });
      writeHttpJson(res, 200, {
        globalServers: { docs: { url: "https://docs.example/mcp" } },
        projectServers: projectMcpServers,
        effectiveServers: {
          docs: { url: "https://docs.example/mcp", ...(projectMcpServers.docs ?? {}) },
        },
        status: [
          {
            name: "docs",
            status: "connected",
            enabled: true,
            toolCount: 1,
            transport: "http",
            exposure: "codemode",
            roles: { router: false, worker: false },
            scope: Object.hasOwn(projectMcpServers, "docs") ? "override" : "global",
          },
        ],
      });
      return;
    }
    if (method === "GET" && url === "/projects/demo/mcp/servers/docs/logs") {
      calls.push({ method, url });
      writeHttpJson(res, 200, {
        server: "docs",
        lines: ["[info] project log line"],
        logPath: "/tmp/demo/mcp.log",
      });
      return;
    }
    if (method === "PUT" && url === "/projects/demo/mcp/servers/docs") {
      const body = await readHttpJson(req);
      calls.push({ method, url, body });
      projectMcpServers = {
        ...projectMcpServers,
        docs: body.config as Record<string, unknown>,
      };
      writeHttpJson(res, 200, {
        globalServers: { docs: { url: "https://docs.example/mcp" } },
        projectServers: projectMcpServers,
        effectiveServers: {
          docs: { url: "https://docs.example/mcp", ...(projectMcpServers.docs ?? {}) },
        },
        status: [{ name: "docs", status: "connected", enabled: true, toolCount: 1 }],
      });
      return;
    }
    if (method === "PUT" && url === "/projects/demo/mcp") {
      const body = await readHttpJson(req);
      calls.push({ method, url, body });
      projectMcpServers = body.servers as Record<string, Record<string, unknown>>;
      writeHttpJson(res, 200, {
        globalServers: {},
        projectServers: projectMcpServers,
        effectiveServers: projectMcpServers,
        status: [{ name: "docs", status: "connected", enabled: true, toolCount: 1 }],
      });
      return;
    }
    if (method === "DELETE" && url === "/projects/demo/mcp/servers/docs") {
      calls.push({ method, url });
      const next = { ...projectMcpServers };
      delete next.docs;
      projectMcpServers = next;
      writeHttpJson(res, 200, {
        globalServers: { docs: { url: "https://docs.example/mcp" } },
        projectServers: projectMcpServers,
        effectiveServers: { docs: { url: "https://docs.example/mcp" } },
        status: [],
      });
      return;
    }
    if (method === "POST" && url === "/projects/demo/mcp/reconnect") {
      const body = await readHttpJson(req);
      calls.push({ method, url, body });
      writeHttpJson(res, 200, {
        status: [
          { name: "docs", status: "connected", enabled: true, toolCount: 1, scope: "project" },
        ],
      });
      return;
    }
    if (method === "GET" && url === "/mcp") {
      calls.push({ method, url });
      writeHttpJson(res, 200, {
        servers: globalMcpServers,
        status: [
          {
            name: "local",
            status: "connected",
            enabled: true,
            toolCount: 0,
            transport: "stdio",
            exposure: "codemode",
            roles: { router: false, worker: true },
            scope: "global",
          },
        ],
      });
      return;
    }
    if (method === "GET" && url === "/mcp/servers/local/logs") {
      calls.push({ method, url });
      writeHttpJson(res, 200, {
        server: "local",
        lines: ["[info] global log line"],
        logPath: "/tmp/mcp.log",
      });
      return;
    }
    if (method === "PUT" && url === "/mcp/servers/local") {
      const body = await readHttpJson(req);
      calls.push({ method, url, body });
      globalMcpServers = {
        ...globalMcpServers,
        local: body.config as Record<string, unknown>,
      };
      writeHttpJson(res, 200, {
        servers: globalMcpServers,
        status: [{ name: "local", status: "connected", enabled: true, toolCount: 0 }],
      });
      return;
    }
    if (method === "POST" && url === "/mcp/servers/oauth-srv/oauth/login") {
      calls.push({ method, url });
      writeHttpJson(res, 201, { sessionId: "sess-1", server: "oauth-srv" });
      return;
    }
    if (method === "GET" && url === "/mcp/servers/oauth-srv/oauth/login/sess-1/stream") {
      calls.push({ method, url });
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write(
        `event: auth_url\ndata: ${JSON.stringify({
          type: "auth_url",
          url: "https://auth.example/authorize",
          redirectUrl: "http://127.0.0.1:9999/callback",
          instructions: "Open browser to sign in.",
        })}\n\n`,
      );
      if (oauthMode === "complete") {
        res.write(
          `event: progress\ndata: ${JSON.stringify({ type: "progress", message: "Exchanging code..." })}\n\n`,
        );
        res.write(`event: complete\ndata: ${JSON.stringify({ type: "complete" })}\n\n`);
        res.end();
      } else if (oauthMode === "error") {
        res.write(
          `event: error\ndata: ${JSON.stringify({
            type: "error",
            code: "oauth_denied",
            message: "Access denied",
          })}\n\n`,
        );
        res.end();
      } else {
        req.on("close", () => res.end());
      }
      return;
    }
    if (method === "POST" && url === "/mcp/servers/oauth-srv/oauth/login/sess-1/cancel") {
      calls.push({ method, url });
      writeHttpJson(res, 200, { ok: true });
      return;
    }
    if (method === "DELETE" && url === "/mcp/servers/oauth-srv/oauth") {
      calls.push({ method, url });
      writeHttpJson(res, 200, { ok: true });
      return;
    }
    if (method === "POST" && url === "/projects/demo/mcp/servers/oauth-srv/oauth/login") {
      calls.push({ method, url });
      writeHttpJson(res, 201, { sessionId: "proj-sess-1", server: "oauth-srv" });
      return;
    }
    if (
      method === "GET" &&
      url === "/projects/demo/mcp/servers/oauth-srv/oauth/login/proj-sess-1/stream"
    ) {
      calls.push({ method, url });
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write(
        `event: auth_url\ndata: ${JSON.stringify({
          type: "auth_url",
          url: "https://auth.example/project-authorize",
          redirectUrl: "http://127.0.0.1:9999/callback",
          instructions: "Open browser to sign in for project.",
        })}\n\n`,
      );
      if (oauthMode === "complete") {
        res.write(
          `event: progress\ndata: ${JSON.stringify({ type: "progress", message: "Exchanging code..." })}\n\n`,
        );
        res.write(`event: complete\ndata: ${JSON.stringify({ type: "complete" })}\n\n`);
        res.end();
      } else if (oauthMode === "error") {
        res.write(
          `event: error\ndata: ${JSON.stringify({
            type: "error",
            code: "oauth_denied",
            message: "Project access denied",
          })}\n\n`,
        );
        res.end();
      } else {
        req.on("close", () => res.end());
      }
      return;
    }
    if (
      method === "POST" &&
      url === "/projects/demo/mcp/servers/oauth-srv/oauth/login/proj-sess-1/cancel"
    ) {
      calls.push({ method, url });
      writeHttpJson(res, 200, { ok: true });
      return;
    }
    if (method === "DELETE" && url === "/projects/demo/mcp/servers/oauth-srv/oauth") {
      calls.push({ method, url });
      writeHttpJson(res, 200, { ok: true });
      return;
    }
    writeHttpJson(res, 404, { code: "not_found", message: `Unhandled ${method} ${url}` });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env: NodeJS.ProcessEnv = {
    EEVEE_HOME: "/tmp/eevee-cli-mock-test",
    EEVEE_URL: `http://127.0.0.1:${address.port}`,
    EEVEE_TOKEN: "test-token",
  };

  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };

  try {
    const run = (argv: string[]) => createProgram(env).parseAsync(["node", "eevee", ...argv]);

    logs.length = 0;
    await run(["skills", "list"]);
    assert.ok(logs[0]?.includes("existing\tglobal\tmode=user (global override, default=model)"));

    logs.length = 0;
    await run(["skills", "list", "--project", "demo", "--json"]);
    assert.equal(JSON.parse(logs[0] ?? "{}").projectPolicy["proj-skill"], "disabled");

    await run(["skills", "set-policy", "new-skill", "disabled"]);
    assert.deepEqual(calls.at(-1), {
      method: "PUT",
      url: "/skills/policy",
      body: { policy: { existing: "user", "new-skill": "disabled" } },
    });

    await run(["skills", "set-policy", "proj-skill", "reset", "--project", "demo"]);
    assert.deepEqual(calls.at(-1), {
      method: "PUT",
      url: "/projects/demo/skills/policy",
      body: { policy: null },
    });

    await run(["skills", "clear-policy"]);
    assert.deepEqual(calls.at(-1), {
      method: "PUT",
      url: "/skills/policy",
      body: { policy: null },
    });

    await run(["mcp", "add", "docs", "--project", "demo", "--no-router", "--no-worker"]);
    assert.deepEqual(calls.at(-1), {
      method: "PUT",
      url: "/projects/demo/mcp/servers/docs",
      body: { config: { roles: { router: false, worker: false } } },
    });

    await run(["mcp", "add", "local", "--command", "npx", "--no-router"]);
    assert.deepEqual(calls.at(-1), {
      method: "PUT",
      url: "/mcp/servers/local",
      body: { config: { command: "npx", roles: { router: false, worker: true } } },
    });

    await run(["mcp", "reconnect", "docs", "--project", "demo"]);
    assert.deepEqual(calls.at(-1), {
      method: "POST",
      url: "/projects/demo/mcp/reconnect",
      body: { server: "docs" },
    });

    await run(["mcp", "remove", "docs", "--project", "demo"]);
    assert.deepEqual(calls.at(-1), {
      method: "DELETE",
      url: "/projects/demo/mcp/servers/docs",
    });

    logs.length = 0;
    await run(["mcp", "status", "--logs"]);
    assert.ok(logs[0]?.includes("[info] global log line"));

    logs.length = 0;
    await run(["mcp", "status", "--project", "demo", "--logs"]);
    assert.ok(logs[0]?.includes("docs\tconnected\ttools=1"));
    assert.ok(logs[0]?.includes("[info] project log line"));

    logs.length = 0;
    await run(["mcp", "logs", "docs", "--project", "demo"]);
    assert.ok(logs[0]?.includes("MCP logs for docs (/tmp/demo/mcp.log):\n[info] project log line"));

    oauthMode = "complete";
    const loginOk = await runCliSubprocess(["mcp", "login", "oauth-srv"], env);
    assert.equal(loginOk.code, 0, loginOk.stderr);
    assert.ok(loginOk.stdout.includes("Open URL: https://auth.example/authorize"));
    assert.ok(loginOk.stdout.includes("Open browser to sign in."));
    assert.ok(loginOk.stdout.includes("Exchanging code..."));
    assert.ok(loginOk.stdout.includes("Authenticated MCP server oauth-srv"));

    oauthMode = "error";
    const loginErr = await runCliSubprocess(["mcp", "login", "oauth-srv"], env);
    assert.equal(loginErr.code, 1);
    assert.ok(loginErr.stderr.includes("Access denied (oauth_denied)"));

    const loginErrJson = await runCliSubprocess(["mcp", "login", "oauth-srv", "--json"], env);
    assert.equal(loginErrJson.code, 1);
    assert.deepEqual(JSON.parse(loginErrJson.stdout), {
      type: "error",
      code: "oauth_denied",
      message: "Access denied",
    });

    oauthMode = "hang";
    const beforeSigint = new Set(process.listeners("SIGINT"));
    const originalStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      const loginPromise = run(["mcp", "login", "oauth-srv", "--json"]);
      await new Promise((resolve) => setTimeout(resolve, 40));
      const addedSigint = process
        .listeners("SIGINT")
        .filter((listener) => !beforeSigint.has(listener));
      assert.equal(addedSigint.length, 1);
      addedSigint[0]?.("SIGINT");
      await loginPromise;
    } finally {
      process.stderr.write = originalStderrWrite;
    }
    assert.ok(
      calls.some(
        (c) => c.method === "POST" && c.url === "/mcp/servers/oauth-srv/oauth/login/sess-1/cancel",
      ),
    );

    logs.length = 0;
    await run(["mcp", "logout", "oauth-srv"]);
    assert.ok(logs.includes("Logged out of MCP server oauth-srv"));

    oauthMode = "complete";
    const projLoginOk = await runCliSubprocess(
      ["mcp", "login", "oauth-srv", "--project", "demo"],
      env,
    );
    assert.equal(projLoginOk.code, 0, projLoginOk.stderr);
    assert.ok(projLoginOk.stdout.includes("Open URL: https://auth.example/project-authorize"));
    assert.ok(projLoginOk.stdout.includes("Open browser to sign in for project."));
    assert.ok(projLoginOk.stdout.includes("Authenticated MCP server oauth-srv"));

    const projLoginJson = await runCliSubprocess(
      ["mcp", "login", "oauth-srv", "--project", "demo", "--json"],
      env,
    );
    assert.equal(projLoginJson.code, 0, projLoginJson.stderr);
    assert.deepEqual(JSON.parse(projLoginJson.stdout), {
      ok: true,
      server: "oauth-srv",
      projectId: "demo",
    });

    oauthMode = "error";
    const projLoginErr = await runCliSubprocess(
      ["mcp", "login", "oauth-srv", "--project", "demo"],
      env,
    );
    assert.equal(projLoginErr.code, 1);
    assert.ok(projLoginErr.stderr.includes("Project access denied (oauth_denied)"));

    oauthMode = "hang";
    const beforeProjSigint = new Set(process.listeners("SIGINT"));
    const originalStderrWrite2 = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      const loginPromise = run(["mcp", "login", "oauth-srv", "--project", "demo", "--json"]);
      await new Promise((resolve) => setTimeout(resolve, 40));
      const addedSigint = process
        .listeners("SIGINT")
        .filter((listener) => !beforeProjSigint.has(listener));
      assert.equal(addedSigint.length, 1);
      addedSigint[0]?.("SIGINT");
      await loginPromise;
    } finally {
      process.stderr.write = originalStderrWrite2;
    }
    assert.ok(
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.url === "/projects/demo/mcp/servers/oauth-srv/oauth/login/proj-sess-1/cancel",
      ),
    );

    logs.length = 0;
    await run(["mcp", "logout", "oauth-srv", "--project", "demo"]);
    assert.ok(logs.includes("Logged out of MCP server oauth-srv"));
    assert.ok(
      calls.some(
        (c) => c.method === "DELETE" && c.url === "/projects/demo/mcp/servers/oauth-srv/oauth",
      ),
    );
  } finally {
    console.log = originalLog;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("mergeMcpAddConfig and shouldSwitchMcpTransport combine MCP add configs cleanly", () => {
  assert.equal(shouldSwitchMcpTransport(undefined, { command: "npx" }), false);
  assert.equal(
    shouldSwitchMcpTransport({ url: "https://old.example/mcp" }, { command: "npx" }),
    true,
  );
  assert.equal(
    shouldSwitchMcpTransport(
      { type: "streamable-http", url: "https://old.example/mcp" },
      { command: "npx" },
    ),
    true,
  );
  assert.equal(
    shouldSwitchMcpTransport({ command: "npx" }, { url: "https://new.example/mcp" }),
    true,
  );
  assert.equal(shouldSwitchMcpTransport({ enabled: false }, { command: "npx" }), false);

  assert.deepEqual(
    mergeMcpAddConfig(
      undefined,
      { command: "npx", roles: { router: false } },
      { isPartialOverride: false, switchTransport: false },
    ),
    { command: "npx", roles: { router: false, worker: true } },
  );
  assert.deepEqual(
    mergeMcpAddConfig(
      undefined,
      { roles: { worker: false } },
      { isPartialOverride: true, switchTransport: false },
    ),
    { roles: { worker: false } },
  );

  assert.deepEqual(
    mergeMcpAddConfig(
      {
        type: "http",
        url: "https://old.example/mcp",
        headers: { Authorization: "Bearer secret" },
        oauth: { clientId: "cid" },
        exposure: "direct",
        toolExposure: { search: "hidden" },
        description: "Docs",
        timeout: 30,
        enabled: false,
        roles: { router: false, worker: true },
      },
      { command: "npx", args: ["-y", "docs-mcp"], env: { LOG: "1" } },
      { isPartialOverride: false, switchTransport: true },
    ),
    {
      command: "npx",
      args: ["-y", "docs-mcp"],
      env: { LOG: "1" },
      exposure: "direct",
      toolExposure: { search: "hidden" },
      description: "Docs",
      timeout: 30,
      enabled: false,
      roles: { router: false, worker: true },
    },
  );

  assert.deepEqual(
    mergeMcpAddConfig(
      {
        type: "stdio",
        command: "npx",
        args: ["-y", "docs-mcp"],
        cwd: "/repo",
        env: { LOG: "1" },
        exposure: "deferred",
        roles: { router: true, worker: false },
      },
      { url: "https://new.example/mcp", headers: { "X-Team": "ai" } },
      { isPartialOverride: false, switchTransport: true },
    ),
    {
      url: "https://new.example/mcp",
      headers: { "X-Team": "ai" },
      exposure: "deferred",
      roles: { router: true, worker: false },
    },
  );
});

test("project update sends atomic merge:true PATCH and mcp add normalizes codemode-deferred and merges/replaces cleanly", async () => {
  const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];

  let project = {
    id: "demo",
    title: "Demo",
    workspaces: ["/ws/demo"],
    tools: {
      router: { ls: false, grep: true },
      worker: { bash: false },
      codemode: { mode: "on", inlineBudget: 1200 },
    },
    createdAt: 1,
    updatedAt: 1,
  };

  let globalServers: Record<string, Record<string, unknown>> = {
    docs: {
      url: "https://docs.example/mcp",
      headers: { Authorization: "Bearer old", "X-Keep": "1" },
      oauth: { clientId: "cid-1", scope: "read" },
      exposure: "direct",
      toolExposure: { query: "hidden" },
      roles: { router: true, worker: false },
      description: "Docs server",
      timeout: 45,
      enabled: true,
    },
    stdio: {
      type: "stdio",
      command: "npx",
      args: ["-y", "mcp-stdio"],
      cwd: "/ws/demo",
      env: { NODE_ENV: "production", DEBUG: "0" },
      exposure: "deferred",
      roles: { router: false, worker: true },
    },
  };

  let projectServers: Record<string, Record<string, unknown>> = {
    docs: {
      exposure: "direct",
      roles: { router: false },
    },
  };

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    assert.ok(rawUrl.startsWith("/api/"), `expected /api/ prefix, got ${rawUrl}`);
    const url = rawUrl.slice(4);

    if (method === "GET" && url === "/projects/demo") {
      calls.push({ method, url });
      writeHttpJson(res, 200, { project });
      return;
    }
    if (method === "PATCH" && url === "/projects/demo") {
      const body = await readHttpJson(req);
      calls.push({ method, url, body });
      project = {
        ...project,
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(body.tools === null
          ? {}
          : body.tools !== undefined
            ? { tools: body.tools as typeof project.tools }
            : {}),
      };
      writeHttpJson(res, 200, { project });
      return;
    }
    if (method === "GET" && url === "/mcp") {
      calls.push({ method, url });
      writeHttpJson(res, 200, {
        servers: globalServers,
        status: Object.keys(globalServers).map((name) => ({
          name,
          status: "connected",
          enabled: true,
          toolCount: 0,
        })),
      });
      return;
    }
    if (method === "PUT" && url.startsWith("/mcp/servers/")) {
      const name = decodeURIComponent(url.slice("/mcp/servers/".length));
      const body = await readHttpJson(req);
      calls.push({ method, url, body });
      globalServers = {
        ...globalServers,
        [name]: body.config as Record<string, unknown>,
      };
      writeHttpJson(res, 200, {
        servers: globalServers,
        status: Object.keys(globalServers).map((serverName) => ({
          name: serverName,
          status: "connected",
          enabled: true,
          toolCount: 0,
        })),
      });
      return;
    }
    if (method === "GET" && url === "/projects/demo/mcp") {
      calls.push({ method, url });
      writeHttpJson(res, 200, {
        globalServers,
        projectServers,
        effectiveServers: globalServers,
        status: [],
      });
      return;
    }
    if (method === "PUT" && url.startsWith("/projects/demo/mcp/servers/")) {
      const name = decodeURIComponent(url.slice("/projects/demo/mcp/servers/".length));
      const body = await readHttpJson(req);
      calls.push({ method, url, body });
      projectServers = {
        ...projectServers,
        [name]: body.config as Record<string, unknown>,
      };
      writeHttpJson(res, 200, {
        globalServers,
        projectServers,
        effectiveServers: globalServers,
        status: [],
      });
      return;
    }
    writeHttpJson(res, 404, { code: "not_found", message: `Unhandled ${method} ${url}` });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env: NodeJS.ProcessEnv = {
    EEVEE_HOME: "/tmp/eevee-cli-merge-test",
    EEVEE_URL: `http://127.0.0.1:${address.port}`,
    EEVEE_TOKEN: "test-token",
  };

  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };

  try {
    const run = (argv: string[]) => createProgram(env).parseAsync(["node", "eevee", ...argv]);

    await run(["project", "update", "demo", "--worker-tools", "+powershell"]);
    assert.deepEqual(calls.at(-1), {
      method: "PATCH",
      url: "/projects/demo",
      body: {
        tools: {
          worker: { powershell: true },
        },
        merge: true,
      },
    });

    await run(["project", "update", "demo", "--codemode-mode", "only"]);
    assert.deepEqual(calls.at(-1), {
      method: "PATCH",
      url: "/projects/demo",
      body: {
        tools: {
          codemode: { mode: "only" },
        },
        merge: true,
      },
    });

    await run(["project", "update", "demo", "--clear-tools"]);
    assert.deepEqual(calls.at(-1), {
      method: "PATCH",
      url: "/projects/demo",
      body: { tools: null },
    });

    await run(["project", "update", "demo", "--title", "Renamed"]);
    assert.deepEqual(calls.at(-1), {
      method: "PATCH",
      url: "/projects/demo",
      body: { title: "Renamed" },
    });

    assert.equal(
      calls.some((c) => c.method === "GET" && c.url === "/projects/demo"),
      false,
    );

    await run([
      "mcp",
      "add",
      "docs",
      "--url",
      "https://docs.example/v2",
      "--header",
      "Authorization=Bearer new",
      "--no-router",
    ]);
    assert.deepEqual(calls.at(-1), {
      method: "PUT",
      url: "/mcp/servers/docs",
      body: {
        config: {
          url: "https://docs.example/v2",
          headers: { Authorization: "Bearer new", "X-Keep": "1" },
          oauth: { clientId: "cid-1", scope: "read" },
          exposure: "direct",
          toolExposure: { query: "hidden" },
          roles: { router: false, worker: false },
          description: "Docs server",
          timeout: 45,
          enabled: true,
        },
      },
    });

    const callsBeforeReplace = calls.length;
    await run([
      "mcp",
      "add",
      "docs",
      "--url",
      "https://docs.example/fresh",
      "--header",
      "X-Only=yes",
      "--replace",
    ]);
    assert.equal(
      calls.slice(callsBeforeReplace).some((c) => c.method === "GET" && c.url === "/mcp"),
      false,
    );
    assert.deepEqual(calls.at(-1), {
      method: "PUT",
      url: "/mcp/servers/docs",
      body: {
        config: {
          url: "https://docs.example/fresh",
          headers: { "X-Only": "yes" },
        },
      },
    });

    await run(["mcp", "add", "stdio", "--url", "https://stdio-now-http.example/mcp"]);
    assert.deepEqual(calls.at(-1), {
      method: "PUT",
      url: "/mcp/servers/stdio",
      body: {
        config: {
          url: "https://stdio-now-http.example/mcp",
          exposure: "deferred",
          roles: { router: false, worker: true },
        },
      },
    });

    await run(["mcp", "add", "docs", "--project", "demo", "--no-worker"]);
    assert.deepEqual(calls.at(-1), {
      method: "PUT",
      url: "/projects/demo/mcp/servers/docs",
      body: {
        config: {
          exposure: "direct",
          roles: { router: false, worker: false },
        },
      },
    });

    await run([
      "mcp",
      "add",
      "docs",
      "--command",
      "npx",
      "--exposure",
      "codemode-deferred",
      "--replace",
    ]);
    assert.deepEqual(calls.at(-1), {
      method: "PUT",
      url: "/mcp/servers/docs",
      body: {
        config: {
          command: "npx",
          exposure: "codemode",
        },
      },
    });

    await run(["mcp", "add", "docs", "--project", "demo", "--exposure", "codemode-deferred"]);
    assert.deepEqual(calls.at(-1), {
      method: "PUT",
      url: "/projects/demo/mcp/servers/docs",
      body: {
        config: {
          exposure: "codemode",
          roles: { router: false, worker: false },
        },
      },
    });
  } finally {
    console.log = originalLog;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("parseNonEmpty, withSignalAbort, and runEngineCommand handle normal, JSON, error, and abort paths", async () => {
  assert.equal(parseNonEmpty("docs", "server name"), "docs");
  assert.equal(parseNonEmpty(" ticket-1 ", "ticketId"), " ticket-1 ");
  assert.throws(() => parseNonEmpty("", "taskId"), /Invalid taskId: must not be empty/);
  assert.throws(
    () => parseNonEmpty(" \t\n ", "server name"),
    /Invalid server name: must not be empty/,
  );

  const beforeSigint = process.listenerCount("SIGINT");
  const beforeSigterm = process.listenerCount("SIGTERM");

  const normalValue = await withSignalAbort(async () => 42);
  assert.equal(normalValue, 42);
  assert.equal(process.listenerCount("SIGINT"), beforeSigint);
  assert.equal(process.listenerCount("SIGTERM"), beforeSigterm);

  await assert.rejects(
    withSignalAbort(async () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(process.listenerCount("SIGINT"), beforeSigint);

  let abortedCallbackCalled = false;
  const beforeSet = new Set(process.listeners("SIGINT"));
  const abortPromise = withSignalAbort(
    (signal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    () => {
      abortedCallbackCalled = true;
    },
  );
  const addedSigint = process.listeners("SIGINT").filter((listener) => !beforeSet.has(listener));
  assert.equal(addedSigint.length, 1);
  addedSigint[0]?.("SIGINT");
  const abortedResult = await abortPromise;
  assert.equal(abortedResult, undefined);
  assert.equal(abortedCallbackCalled, true);
  assert.equal(process.listenerCount("SIGINT"), beforeSigint);

  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/settings") {
      writeHttpJson(res, 200, { maxActiveWorkers: 3 });
      return;
    }
    writeHttpJson(res, 404, { code: "not_found", message: "Not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env: NodeJS.ProcessEnv = {
    EEVEE_HOME: "/tmp/eevee-cli-helper-test",
    EEVEE_URL: `http://127.0.0.1:${address.port}`,
    EEVEE_TOKEN: "test-token",
  };
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  try {
    await runEngineCommand(
      env,
      {},
      (client) => client.getSettings(),
      (settings) => `workers=${settings.maxActiveWorkers}`,
    );
    assert.equal(logs[0], "workers=3");

    logs.length = 0;
    await runEngineCommand(
      env,
      { json: true },
      (client) => client.getSettings(),
      () => "should-not-format",
    );
    assert.deepEqual(JSON.parse(logs[0] ?? "{}"), { maxActiveWorkers: 3 });
  } finally {
    console.log = originalLog;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("login-ui drives provider login (menu, auth events, select, secret echo muting) and MCP OAuth", async () => {
  const submittedInputs: Array<{ url: string; body: Record<string, unknown> }> = [];
  const cancelledUrls: string[] = [];
  let mcpMode: "complete" | "error" | "eof" = "complete";

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    assert.ok(rawUrl.startsWith("/api/"), `expected /api/ prefix, got ${rawUrl}`);
    const url = rawUrl.slice(4);

    if (method === "GET" && url === "/providers") {
      writeHttpJson(res, 200, {
        providers: [
          {
            id: "dual",
            name: "Dual Provider",
            authMethods: {
              apiKey: true,
              apiKeyLogin: true,
              oauth: true,
              oauthLabel: "Browser OAuth",
            },
            configured: false,
            modelCount: 1,
          },
          {
            id: "apikey-only",
            name: "API Key Only",
            authMethods: { apiKey: true, apiKeyLogin: false, oauth: false },
            configured: false,
            modelCount: 1,
          },
        ],
      });
      return;
    }
    if (method === "POST" && url === "/providers/dual/auth/login") {
      const body = await readHttpJson(req);
      writeHttpJson(res, 201, { sessionId: "prov-1", providerId: "dual", type: body.type });
      return;
    }
    if (method === "GET" && url === "/providers/dual/auth/login/prov-1/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(
        `event: auth\ndata: ${JSON.stringify({
          type: "auth_url",
          url: "https://dual.example/auth",
          instructions: "Sign in via browser",
        })}\n\n`,
      );
      res.write(
        `event: auth\ndata: ${JSON.stringify({
          type: "device_code",
          userCode: "ABCD-1234",
          verificationUri: "https://dual.example/device",
        })}\n\n`,
      );
      res.write(
        `event: prompt\ndata: ${JSON.stringify({
          promptId: "p-region",
          type: "select",
          message: "Pick region",
          options: [
            { id: "us", label: "US East", description: "Default" },
            { id: "eu", label: "EU West" },
          ],
        })}\n\n`,
      );
      res.write(
        `event: prompt\ndata: ${JSON.stringify({
          promptId: "p-secret",
          type: "secret",
          message: "Enter secret token",
        })}\n\n`,
      );
      res.write(
        `event: complete\ndata: ${JSON.stringify({ providerId: "dual", type: "oauth" })}\n\n`,
      );
      res.end();
      return;
    }
    if (method === "POST" && url === "/providers/dual/auth/login/prov-1/input") {
      submittedInputs.push({ url, body: await readHttpJson(req) });
      writeHttpJson(res, 200, { ok: true });
      return;
    }
    if (method === "POST" && url === "/providers/dual/auth/login/prov-1/cancel") {
      cancelledUrls.push(url);
      writeHttpJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && url === "/projects/demo/mcp/servers/docs/oauth/login") {
      writeHttpJson(res, 201, { sessionId: "mcp-1", server: "docs" });
      return;
    }
    if (method === "GET" && url === "/projects/demo/mcp/servers/docs/oauth/login/mcp-1/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(
        `event: auth_url\ndata: ${JSON.stringify({
          type: "auth_url",
          url: "https://mcp.example/authorize",
          redirectUrl: "http://127.0.0.1:4000/cb",
          instructions: "Paste redirect URL below.",
        })}\n\n`,
      );
      if (mcpMode === "eof") {
        res.end();
        return;
      }
      if (mcpMode === "error") {
        res.write(
          `event: error\ndata: ${JSON.stringify({
            type: "error",
            code: "access_denied",
            message: "User denied",
          })}\n\n`,
        );
        res.end();
        return;
      }
      const checkDone = setInterval(() => {
        if (submittedInputs.some((entry) => entry.url.endsWith("/mcp-1/input"))) {
          clearInterval(checkDone);
          res.write(
            `event: progress\ndata: ${JSON.stringify({ type: "progress", message: "Verified!" })}\n\n`,
          );
          res.write(`event: complete\ndata: ${JSON.stringify({ type: "complete" })}\n\n`);
          res.end();
        }
      }, 15);
      req.on("close", () => clearInterval(checkDone));
      return;
    }
    if (method === "POST" && url === "/projects/demo/mcp/servers/docs/oauth/login/mcp-1/input") {
      submittedInputs.push({ url, body: await readHttpJson(req) });
      writeHttpJson(res, 200, { ok: true });
      return;
    }
    writeHttpJson(res, 404, { code: "not_found", message: `Unhandled ${method} ${url}` });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new EeveeClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    token: "test-token",
  });

  const collectStream = (stream: PassThrough) => {
    let text = "";
    stream.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
    });
    return () => text;
  };

  try {
    await assert.rejects(
      runProviderLogin({ client, providerId: "missing" }),
      /Unknown provider "missing"/,
    );
    await assert.rejects(
      runProviderLogin({ client, providerId: "apikey-only", oauth: true }),
      /does not support OAuth login/,
    );
    await assert.rejects(
      runProviderLogin({ client, providerId: "apikey-only" }),
      /does not support interactive login; pass --api-key <key>/,
    );

    const provIn = new PassThrough();
    const provOut = new PassThrough();
    const provErr = new PassThrough();
    const readProvOut = collectStream(provOut);
    const readProvErr = collectStream(provErr);

    const provPromise = runProviderLogin({
      client,
      providerId: "dual",
      json: true,
      streams: { stdin: provIn, stdout: provOut, stderr: provErr, isTTY: true },
    });

    const waitForPrompt = async (read: () => string, needle: string) => {
      const deadline = Date.now() + 2000;
      while (!read().includes(needle)) {
        if (Date.now() > deadline)
          throw new Error(`Timed out waiting for "${needle}" in:\n${read()}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    await waitForPrompt(readProvErr, "Select [1/2]: ");
    provIn.write("1\n");
    await waitForPrompt(readProvErr, "Select option: ");
    provIn.write("2\n");
    await waitForPrompt(readProvErr, "Enter secret token: ");
    provIn.write("super-secret-token\n");

    const provResult = await provPromise;
    assert.deepEqual(provResult, { providerId: "dual", type: "oauth" });
    assert.equal(readProvOut(), "");
    const errText = readProvErr();
    assert.ok(errText.includes("Open URL: https://dual.example/auth"));
    assert.ok(errText.includes("Enter code ABCD-1234 at https://dual.example/device"));
    assert.ok(errText.includes("1) US East (us) — Default"));
    assert.equal(errText.includes("super-secret-token"), false);
    assert.deepEqual(submittedInputs.slice(0, 2), [
      {
        url: "/providers/dual/auth/login/prov-1/input",
        body: { promptId: "p-region", value: "eu" },
      },
      {
        url: "/providers/dual/auth/login/prov-1/input",
        body: { promptId: "p-secret", value: "super-secret-token" },
      },
    ]);

    mcpMode = "complete";
    const mcpIn = new PassThrough();
    const mcpOut = new PassThrough();
    const mcpErr = new PassThrough();
    const readMcpOut = collectStream(mcpOut);
    const mcpPromise = runMcpOAuthLogin({
      client,
      serverName: "docs",
      projectId: "demo",
      streams: { stdin: mcpIn, stdout: mcpOut, stderr: mcpErr, isTTY: true },
    });
    await waitForPrompt(readMcpOut, "Paste redirect URL");
    mcpIn.write("http://127.0.0.1:4000/cb?code=xyz\n");
    const mcpResult = await mcpPromise;
    assert.deepEqual(mcpResult, { ok: true, server: "docs", projectId: "demo" });
    assert.ok(readMcpOut().includes("Open URL: https://mcp.example/authorize"));
    assert.ok(readMcpOut().includes("Verified!"));
    assert.deepEqual(submittedInputs.at(-1), {
      url: "/projects/demo/mcp/servers/docs/oauth/login/mcp-1/input",
      body: { redirectUrl: "http://127.0.0.1:4000/cb?code=xyz" },
    });

    mcpMode = "error";
    await assert.rejects(
      runMcpOAuthLogin({
        client,
        serverName: "docs",
        projectId: "demo",
        streams: {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          isTTY: false,
        },
      }),
      /User denied \(access_denied\)/,
    );

    const prevExitCode = process.exitCode;
    try {
      const mcpErrJson = await runMcpOAuthLogin({
        client,
        serverName: "docs",
        projectId: "demo",
        json: true,
        streams: {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          isTTY: false,
        },
      });
      assert.deepEqual(mcpErrJson, {
        type: "error",
        code: "access_denied",
        message: "User denied",
      });
      assert.equal(process.exitCode, 1);
    } finally {
      process.exitCode = prevExitCode;
    }

    mcpMode = "eof";
    await assert.rejects(
      runMcpOAuthLogin({
        client,
        serverName: "docs",
        projectId: "demo",
        streams: {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          isTTY: false,
        },
      }),
      /MCP OAuth sign-in stream ended unexpectedly/,
    );
    assert.equal(cancelledUrls.length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("ev task list calls GET /projects/:id/tasks and /projects/:id/tickets/:tid/tasks directly", async () => {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    assert.ok(rawUrl.startsWith("/api/"), `expected /api/ prefix, got ${rawUrl}`);
    const url = rawUrl.slice(4);
    calls.push(`${req.method ?? "GET"} ${url}`);
    if (req.method === "GET" && url.startsWith("/projects/demo/tasks")) {
      writeHttpJson(res, 200, {
        tasks: [
          {
            id: "task-1",
            ticketId: "ticket-b2b2b2",
            command: "npm test",
            status: "running",
            startedAt: 200,
          },
        ],
      });
      return;
    }
    if (req.method === "GET" && url.startsWith("/projects/demo/tickets/ticket-a1a1a1/tasks")) {
      writeHttpJson(res, 200, {
        tasks: [
          {
            id: "task-9",
            command: "echo hi",
            status: "completed",
            exitCode: 0,
            startedAt: 100,
            endedAt: 120,
          },
        ],
      });
      return;
    }
    writeHttpJson(res, 404, { code: "not_found", message: `Unhandled ${url}` });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env: NodeJS.ProcessEnv = {
    EEVEE_HOME: "/tmp/eevee-cli-task-list-test",
    EEVEE_URL: `http://127.0.0.1:${address.port}`,
    EEVEE_TOKEN: "test-token",
  };
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };

  try {
    const run = (argv: string[]) => createProgram(env).parseAsync(["node", "eevee", ...argv]);

    await run(["task", "list", "demo", "--status", "active", "--limit", "5"]);
    assert.deepEqual(calls, ["GET /projects/demo/tasks?status=active&limit=5"]);
    assert.equal(logs[0], "ticket-b2b2b2\ttask-1\trunning\tnpm test");

    logs.length = 0;
    await run(["task", "list", "-p", "demo", "--json"]);
    assert.equal(calls.at(-1), "GET /projects/demo/tasks");
    assert.deepEqual(JSON.parse(logs[0] ?? "{}"), {
      tasks: [
        {
          id: "task-1",
          ticketId: "ticket-b2b2b2",
          command: "npm test",
          status: "running",
          startedAt: 200,
        },
      ],
    });

    logs.length = 0;
    await run(["task", "list", "demo", "ticket-a1a1a1", "--status", "finished"]);
    assert.equal(calls.at(-1), "GET /projects/demo/tickets/ticket-a1a1a1/tasks?status=finished");
    assert.equal(logs[0], "task-9\tcompleted (exit 0)\techo hi");
  } finally {
    console.log = originalLog;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("bounded integer parsers and parseModelAndToolFlags validate bounds and omit empty overrides", () => {
  assert.equal(parsePositiveIntFlag("1", "--limit"), 1);
  assert.throws(() => parsePositiveIntFlag("0", "--limit"), /expected positive integer/);
  assert.throws(() => parsePositiveIntFlag("01", "--limit"), /expected positive integer/);
  assert.equal(parseNonNegativeIntFlag("0", "--budget"), 0);
  assert.throws(() => parseNonNegativeIntFlag("-1", "--budget"), /expected non-negative integer/);
  assert.equal(parseIntRangeFlag("0", "--context", 0, 5), 0);
  assert.equal(parseIntRangeFlag("5", "--context", 0, 5), 5);
  assert.throws(() => parseIntRangeFlag("6", "--context", 0, 5), /expected integer 0\.\.5/);

  assert.deepEqual(parseModelAndToolFlags({}), {});
  assert.deepEqual(
    parseModelAndToolFlags({
      routerModel: "openai/gpt-4o",
      workerTools: "+powershell,-bash",
      codemodeMode: "only",
    }),
    {
      models: { router: { provider: "openai", modelId: "gpt-4o" } },
      tools: { worker: { powershell: true, bash: false }, codemode: { mode: "only" } },
    },
  );
});

test("runAbortableEngineCommand and runStreamCommand handle normal, JSON, abort, and error paths", async () => {
  const emptyState = {
    projectId: "demo",
    version: 1,
    router: { activity: "idle" },
    tickets: [],
    inbox: [],
  };
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/settings") {
      writeHttpJson(res, 200, { maxActiveWorkers: 7 });
      return;
    }
    if (req.method === "GET" && req.url === "/api/projects/demo/state/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`event: state\ndata: ${JSON.stringify(emptyState)}\n\n`);
      res.write(`event: end\ndata: ${JSON.stringify({ reason: "closed" })}\n\n`);
      res.end();
      return;
    }
    writeHttpJson(res, 404, { code: "not_found", message: "Not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env: NodeJS.ProcessEnv = {
    EEVEE_HOME: "/tmp/eevee-cli-abort-stream-test",
    EEVEE_URL: `http://127.0.0.1:${address.port}`,
    EEVEE_TOKEN: "test-token",
  };

  const logs: string[] = [];
  const stdoutChunks: string[] = [];
  const originalLog = console.log;
  const originalWrite = process.stdout.write.bind(process.stdout);
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;

  const beforeSigint = process.listenerCount("SIGINT");
  try {
    await runAbortableEngineCommand(
      env,
      {},
      async (client, signal) => {
        assert.equal(signal.aborted, false);
        return client.getSettings();
      },
      (s) => `workers=${s.maxActiveWorkers}`,
    );
    assert.deepEqual(logs, ["workers=7"]);

    logs.length = 0;
    await runAbortableEngineCommand(
      env,
      { json: true },
      (client) => client.getSettings(),
      () => "ignored",
    );
    assert.deepEqual(JSON.parse(logs[0] ?? "{}"), { maxActiveWorkers: 7 });

    logs.length = 0;
    await runAbortableEngineCommand(
      env,
      {},
      async () => undefined,
      () => "never-printed",
    );
    assert.deepEqual(logs, []);

    let abortHookRan = false;
    const beforeSet = new Set(process.listeners("SIGINT"));
    const abortedRun = runAbortableEngineCommand(
      env,
      {},
      (_client, signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
      (v) => v,
      () => {
        abortHookRan = true;
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    const addedSigint = process.listeners("SIGINT").filter((listener) => !beforeSet.has(listener));
    assert.equal(addedSigint.length, 1);
    addedSigint[0]?.("SIGINT");
    await abortedRun;
    assert.equal(abortHookRan, true);
    assert.deepEqual(logs, []);

    await assert.rejects(
      runAbortableEngineCommand(
        env,
        {},
        async () => {
          throw new Error("command-boom");
        },
        (v) => String(v),
      ),
      /command-boom/,
    );

    const seenEvents: string[] = [];
    await runStreamCommand(
      env,
      {},
      (client, signal) => client.streamProjectState("demo", { signal }),
      (event) => {
        seenEvents.push(event.type);
      },
    );
    assert.deepEqual(seenEvents, ["state", "end"]);

    stdoutChunks.length = 0;
    await runStreamCommand(
      env,
      { json: true },
      (client, signal) => client.streamProjectState("demo", { signal }),
      () => {
        throw new Error("should not call onEvent in json mode");
      },
      (event) => (event.type === "state" ? event.state : undefined),
    );
    assert.deepEqual(
      stdoutChunks.map((line) => JSON.parse(line.trim())),
      [emptyState],
    );
    assert.equal(process.listenerCount("SIGINT"), beforeSigint);
  } finally {
    console.log = originalLog;
    process.stdout.write = originalWrite;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("login-ui handles pre-aborted signals and active abort cancellation in both standalone and CLI modes", async () => {
  const cancelledUrls: string[] = [];
  let providerListCalls = 0;

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    assert.ok(rawUrl.startsWith("/api/"), `expected /api/ prefix, got ${rawUrl}`);
    const url = rawUrl.slice(4);

    if (method === "GET" && url === "/providers") {
      providerListCalls += 1;
      writeHttpJson(res, 200, {
        providers: [
          {
            id: "dual",
            name: "Dual Provider",
            authMethods: { apiKey: true, apiKeyLogin: false, oauth: true },
            configured: false,
            modelCount: 1,
          },
        ],
      });
      return;
    }
    if (method === "POST" && url === "/providers/dual/auth/login") {
      writeHttpJson(res, 201, { sessionId: "prov-hang", providerId: "dual", type: "oauth" });
      return;
    }
    if (method === "GET" && url === "/providers/dual/auth/login/prov-hang/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(
        `event: auth\ndata: ${JSON.stringify({ type: "auth_url", url: "https://dual.example/auth" })}\n\n`,
      );
      req.on("close", () => res.end());
      return;
    }
    if (method === "POST" && url === "/providers/dual/auth/login/prov-hang/cancel") {
      cancelledUrls.push(url);
      writeHttpJson(res, 200, { ok: true });
      return;
    }
    if (method === "POST" && url === "/mcp/servers/docs/oauth/login") {
      writeHttpJson(res, 201, { sessionId: "mcp-hang", server: "docs" });
      return;
    }
    if (method === "GET" && url === "/mcp/servers/docs/oauth/login/mcp-hang/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(
        `event: auth_url\ndata: ${JSON.stringify({
          type: "auth_url",
          url: "https://mcp.example/authorize",
          redirectUrl: "http://127.0.0.1:4000/cb",
        })}\n\n`,
      );
      req.on("close", () => res.end());
      return;
    }
    if (method === "POST" && url === "/mcp/servers/docs/oauth/login/mcp-hang/cancel") {
      cancelledUrls.push(url);
      writeHttpJson(res, 200, { ok: true });
      return;
    }
    writeHttpJson(res, 404, { code: "not_found", message: `Unhandled ${method} ${url}` });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new EeveeClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    token: "test-token",
  });
  const env: NodeJS.ProcessEnv = {
    EEVEE_HOME: "/tmp/eevee-cli-login-abort-test",
    EEVEE_URL: `http://127.0.0.1:${address.port}`,
    EEVEE_TOKEN: "test-token",
  };

  try {
    const preAborted = new AbortController();
    preAborted.abort();
    assert.equal(
      await runProviderLogin({ client, providerId: "dual", signal: preAborted.signal }),
      undefined,
    );
    assert.equal(providerListCalls, 0);

    const beforeSigint = process.listenerCount("SIGINT");
    const mcpAbort = new AbortController();
    const mcpPromise = runMcpOAuthLogin({
      client,
      serverName: "docs",
      signal: mcpAbort.signal,
      streams: {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        isTTY: false,
      },
    });
    assert.equal(process.listenerCount("SIGINT"), beforeSigint);
    await new Promise((r) => setTimeout(r, 40));
    mcpAbort.abort();
    assert.equal(await mcpPromise, undefined);
    assert.ok(cancelledUrls.includes("/mcp/servers/docs/oauth/login/mcp-hang/cancel"));

    const beforeSet = new Set(process.listeners("SIGINT"));
    const originalStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      const cliLogin = createProgram(env).parseAsync([
        "node",
        "eevee",
        "auth",
        "login",
        "dual",
        "--json",
      ]);
      await new Promise((r) => setTimeout(r, 40));
      const addedSigint = process
        .listeners("SIGINT")
        .filter((listener) => !beforeSet.has(listener));
      assert.equal(addedSigint.length, 1);
      addedSigint[0]?.("SIGINT");
      await cliLogin;
    } finally {
      process.stderr.write = originalStderrWrite;
    }
    assert.ok(cancelledUrls.includes("/providers/dual/auth/login/prov-hang/cancel"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("formatApiError, formatCliError, CliExitError, and exit codes format errors uniformly", () => {
  assert.equal(EXIT_OK, 0);
  assert.equal(EXIT_ERROR, 1);
  assert.equal(EXIT_CANCELLED, 2);
  assert.equal(EXIT_SIGINT, 130);

  const apiErr = new EeveeApiError(412, {
    code: "not_ready",
    message: "Router model is not configured.",
    detail: "router_model_unconfigured",
  });
  assert.equal(
    formatApiError(apiErr.error),
    "[not_ready] Router model is not configured. (router_model_unconfigured)",
  );
  assert.equal(
    formatCliError(apiErr, false),
    "[not_ready] Router model is not configured. (router_model_unconfigured)",
  );
  assert.deepEqual(JSON.parse(formatCliError(apiErr, true)), {
    error: {
      code: "not_ready",
      message: "Router model is not configured.",
      detail: "router_model_unconfigured",
    },
  });

  const plainApiErr = new EeveeApiError(404, {
    code: "not_found",
    message: "Unknown ticket",
  });
  assert.equal(formatCliError(plainApiErr, false), "[not_found] Unknown ticket");

  const generic = new Error("bad flag");
  assert.equal(formatCliError(generic, false), "bad flag");
  assert.deepEqual(JSON.parse(formatCliError(generic, true)), {
    error: { code: "cli_error", message: "bad flag" },
  });

  const exitErr = new CliExitError(EXIT_CANCELLED, "stopped", { printed: true });
  assert.equal(exitErr.exitCode, 2);
  assert.equal(exitErr.printed, true);
});

test("parseTicketId, parseInboxId, and parseTodoUpdateFlag validate inputs", () => {
  assert.equal(parseTicketId("ticket-a1b2c3"), "ticket-a1b2c3");
  assert.throws(() => parseTicketId("ticket-1"), /Invalid ticketId/);
  assert.equal(parseInboxId("inb-12"), "inb-12");
  assert.throws(() => parseInboxId("inb-0"), /Invalid inboxId/);

  assert.deepEqual(parseTodoUpdateFlag("todo-a1b2c3=completed"), {
    op: "update",
    id: "todo-a1b2c3",
    status: "completed",
  });
  assert.deepEqual(parseTodoUpdateFlag("todo-a1b2c3=in_progress:Write unit tests"), {
    op: "update",
    id: "todo-a1b2c3",
    status: "in_progress",
    content: "Write unit tests",
  });
  assert.deepEqual(parseTodoUpdateFlag("todo-a1b2c3=:Renamed todo"), {
    op: "update",
    id: "todo-a1b2c3",
    content: "Renamed todo",
  });
  assert.throws(() => parseTodoUpdateFlag("todo-a1b2c3"), /Invalid --update-todo/);
  assert.throws(() => parseTodoUpdateFlag("todo-bad=completed"), /Invalid --update-todo/);
  assert.throws(() => parseTodoUpdateFlag("todo-a1b2c3=done"), /Invalid --update-todo/);
  assert.throws(() => parseTodoUpdateFlag("todo-a1b2c3=pending:   "), /must not be empty/);
});

test("resolveProjectId resolves explicit -p, exact/deepest workspace match, single fallback, and errors", async () => {
  const rootWs = resolve("/tmp/ev-proj-root");
  const nestedWs = resolve("/tmp/ev-proj-root/packages/app");
  const siblingWs = resolve("/tmp/ev-proj-root-sibling");
  let projectList: Array<{
    id: string;
    title: string;
    workspaces: string[];
    createdAt: number;
    updatedAt: number;
  }> = [
    { id: "root", title: "Root", workspaces: [rootWs], createdAt: 1, updatedAt: 1 },
    { id: "nested", title: "Nested", workspaces: [nestedWs], createdAt: 2, updatedAt: 2 },
  ];

  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/projects") {
      writeHttpJson(res, 200, { projects: projectList });
      return;
    }
    writeHttpJson(res, 404, { code: "not_found", message: "Not found" });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new EeveeClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    token: "test-token",
  });

  try {
    assert.equal(await resolveProjectId(client, "explicit-1", siblingWs), "explicit-1");
    await assert.rejects(resolveProjectId(client, "../bad"), /Invalid --project/);

    assert.equal(await resolveProjectId(client, undefined, rootWs), "root");
    assert.equal(await resolveProjectId(client, undefined, join(rootWs, "docs")), "root");
    assert.equal(await resolveProjectId(client, undefined, nestedWs), "nested");
    assert.equal(await resolveProjectId(client, undefined, join(nestedWs, "src")), "nested");

    // Sibling path sharing string prefix must NOT match rootWs
    await assert.rejects(
      resolveProjectId(client, undefined, siblingWs),
      /Multiple projects exist \(root, nested\).*Pass -p <project>/,
    );

    // Single project fallback when cwd does not match any workspace
    projectList = [{ id: "only", title: "Only", workspaces: [rootWs], createdAt: 1, updatedAt: 1 }];
    assert.equal(await resolveProjectId(client, undefined, siblingWs), "only");

    // Zero projects
    projectList = [];
    await assert.rejects(resolveProjectId(client, undefined, siblingWs), /No projects found/);
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("formatDoctorReport groups readiness issues by area and includes diagnostics summary", () => {
  const notReady = formatDoctorReport({
    ready: false,
    reachable: true,
    daemon: { status: "running", enginePid: 123, url: "http://127.0.0.1:7788", restartCount: 0 },
    issues: [
      { code: "workspace_missing", area: "workspace", message: "Missing /nope" },
      { code: "router_model_unconfigured", area: "router_model", message: "No router model" },
      { code: "provider_unauthenticated", area: "auth", message: "No auth" },
    ],
    diagnostics: {
      uptimeMs: 65_000,
      dataDir: "/tmp/eevee",
      projects: [
        {
          id: "demo",
          title: "Demo",
          state: "active",
          activeTickets: 2,
          totalTickets: 5,
          pendingInbox: 1,
          dreamerRunning: true,
        },
      ],
      recentLogs: [],
    },
  });
  assert.ok(notReady.includes("Status: NOT READY (3 issue(s))"));
  assert.ok(notReady.indexOf("[router_model]") < notReady.indexOf("[auth]"));
  assert.ok(notReady.indexOf("[auth]") < notReady.indexOf("[workspace]"));
  assert.ok(
    notReady.includes(
      "demo (Demo) [active] — activeTickets=2, totalTickets=5, pendingInbox=1, dreamerRunning=true",
    ),
  );

  const ready = formatDoctorReport({
    ready: true,
    reachable: true,
    daemon: { status: "stopped", restartCount: 0 },
    issues: [],
    diagnostics: { uptimeMs: 2_000, dataDir: "/tmp/eevee", projects: [], recentLogs: [] },
  });
  assert.ok(ready.includes("Status: READY"));
  assert.ok(ready.includes("Readiness: all checks passed."));
  assert.ok(ready.includes("Projects: none."));
});

test("ConversationWatchRenderer renders tool calls, tool results, notices, stopReason errors, and deduplicated runFailures via parseConversationView", () => {
  const out: string[] = [];
  const err: string[] = [];
  const renderer = new ConversationWatchRenderer((chunk) => out.push(chunk), {
    writeError: (chunk) => err.push(chunk),
  });

  renderer.onSnapshot({
    conversation: { id: 1 },
    entries: [
      {
        id: 1,
        conversationId: 1,
        kind: "eevee.notice",
        model: [{ role: "user", content: "Handoff" }],
      },
      {
        id: 2,
        conversationId: 1,
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            content: [
              { type: "text", text: "Checking..." },
              { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
            ],
          },
        ],
      },
      {
        id: 3,
        conversationId: 1,
        kind: "pi.toolResult",
        model: [{ role: "toolResult", toolName: "read", isError: true, content: "ENOENT" }],
      },
    ],
    docs: { "pi.live": {} },
  });

  renderer.onPatch({
    conversation: { id: 1 },
    entries: [
      {
        id: 1,
        conversationId: 1,
        kind: "eevee.notice",
        model: [{ role: "user", content: "Handoff" }],
      },
      {
        id: 2,
        conversationId: 1,
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            content: [
              { type: "text", text: "Checking..." },
              { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
            ],
          },
        ],
      },
      {
        id: 3,
        conversationId: 1,
        kind: "pi.toolResult",
        model: [{ role: "toolResult", toolName: "read", isError: true, content: "ENOENT" }],
      },
      {
        id: 4,
        conversationId: 1,
        kind: "pi.assistant",
        model: [
          { role: "assistant", content: [], stopReason: "error", errorMessage: "401 denied" },
        ],
      },
    ],
    docs: { "pi.live": { runFailure: { reason: "model_error", detail: "401 denied" } } },
  });

  // Repeated identical patch should NOT duplicate runFailure
  renderer.onPatch({
    conversation: { id: 1 },
    entries: [],
    docs: { "pi.live": { runFailure: { reason: "model_error", detail: "401 denied" } } },
  });

  const outText = out.join("");
  const errText = err.join("");
  assert.ok(outText.includes("[notice] Handoff\n"));
  assert.ok(outText.includes("[assistant] Checking...\n"));
  assert.ok(outText.includes('[toolCall] read({"path":"a.ts"})\n'));
  assert.ok(outText.includes("[toolResult:read error] ENOENT\n"));
  assert.ok(errText.includes("[error] 401 denied\n"));
  assert.equal(errText.split("[runFailure] model_error: 401 denied").length - 1, 1);
});

test("sendAndWait handles success, model_error, aborted, stream failed, and unexpected end with accurate exit codes", async () => {
  type Scenario =
    | "ok"
    | "error_entry"
    | "run_failure"
    | "aborted"
    | "stream_failed"
    | "unexpected_end";
  let scenario: Scenario = "ok";

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = (req.url ?? "/").slice(4);

    if (method === "GET" && url === "/projects/demo/router/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(
        `event: snapshot\ndata: ${JSON.stringify({
          view: { conversation: { id: 1 }, entries: [], docs: { "pi.live": {} } },
        })}\n\n`,
      );
      req.on("close", () => res.end());
      // Wait briefly until send arrives, then push scenario patch
      setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        if (scenario === "stream_failed") {
          res.write(`event: failed\ndata: ${JSON.stringify({ message: "Watch crashed" })}\n\n`);
          res.end();
          return;
        }
        if (scenario === "unexpected_end") {
          res.write(`event: end\ndata: ${JSON.stringify({ reason: "closed" })}\n\n`);
          res.end();
          return;
        }
        if (scenario === "ok") {
          const ops = [
            [
              "s",
              ["entries"],
              [
                {
                  id: 1,
                  conversationId: 1,
                  kind: "pi.user",
                  model: [{ role: "user", content: "hi" }],
                },
                {
                  id: 2,
                  conversationId: 1,
                  kind: "pi.assistant",
                  model: [
                    {
                      role: "assistant",
                      content: [{ type: "text", text: "Hello back" }],
                      stopReason: "stop",
                    },
                  ],
                },
              ],
            ],
          ];
          res.write(`event: patch\ndata: ${JSON.stringify({ ops, retired: false })}\n\n`);
        } else if (scenario === "error_entry") {
          const ops = [
            [
              "s",
              ["entries"],
              [
                {
                  id: 1,
                  conversationId: 1,
                  kind: "pi.user",
                  model: [{ role: "user", content: "hi" }],
                },
                {
                  id: 2,
                  conversationId: 1,
                  kind: "pi.assistant",
                  model: [
                    {
                      role: "assistant",
                      content: [],
                      stopReason: "error",
                      errorMessage: "Rate limited",
                    },
                  ],
                },
              ],
            ],
          ];
          res.write(`event: patch\ndata: ${JSON.stringify({ ops, retired: false })}\n\n`);
        } else if (scenario === "run_failure") {
          const ops = [
            [
              "s",
              ["docs", "pi.live"],
              { runFailure: { reason: "model_error", detail: "Provider 401" } },
            ],
          ];
          res.write(`event: patch\ndata: ${JSON.stringify({ ops, retired: false })}\n\n`);
        } else if (scenario === "aborted") {
          const ops = [["s", ["docs", "pi.live"], { runFailure: { reason: "aborted" } }]];
          res.write(`event: patch\ndata: ${JSON.stringify({ ops, retired: false })}\n\n`);
        }
      }, 30);
      return;
    }

    if (method === "POST" && url === "/projects/demo/router/messages") {
      await readHttpJson(req);
      writeHttpJson(res, 202, { ok: true });
      return;
    }

    writeHttpJson(res, 404, { code: "not_found", message: `Unhandled ${method} ${url}` });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new EeveeClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    token: "test-token",
  });

  const runScenario = async (nextScenario: Scenario, json = false) => {
    scenario = nextScenario;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let outText = "";
    let errText = "";
    stdout.on("data", (chunk: Buffer) => {
      outText += chunk.toString("utf8");
    });
    stderr.on("data", (chunk: Buffer) => {
      errText += chunk.toString("utf8");
    });
    let exitCode = EXIT_OK;
    try {
      await sendAndWait({ client, projectId: "demo", text: "hi", json, stdout, stderr });
    } catch (error) {
      assert.ok(error instanceof CliExitError);
      exitCode = error.exitCode;
    }
    return { exitCode, outText, errText };
  };

  try {
    const okRes = await runScenario("ok", true);
    assert.equal(okRes.exitCode, EXIT_OK);
    assert.equal(JSON.parse(okRes.outText).text, "Hello back");

    const errEntry = await runScenario("error_entry");
    assert.equal(errEntry.exitCode, EXIT_ERROR);
    assert.ok(errEntry.errText.includes("Rate limited"));

    const runFail = await runScenario("run_failure", true);
    assert.equal(runFail.exitCode, EXIT_ERROR);
    assert.equal(JSON.parse(runFail.errText).error.code, "model_error");

    const aborted = await runScenario("aborted");
    assert.equal(aborted.exitCode, EXIT_CANCELLED);
    assert.ok(aborted.errText.includes("[aborted]"));

    const failedStream = await runScenario("stream_failed");
    assert.equal(failedStream.exitCode, EXIT_ERROR);
    assert.ok(failedStream.errText.includes("Watch crashed"));

    const unexpectedEnd = await runScenario("unexpected_end");
    assert.equal(unexpectedEnd.exitCode, EXIT_ERROR);
    assert.ok(unexpectedEnd.errText.includes("stream_ended"));
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("runChatSession handles turns, slash commands, recoverable ApiErrors, /exit, and runSetup configures non-interactively", async () => {
  const actions: string[] = [];
  let streamRes: ServerResponse | undefined;
  let settings: Record<string, unknown> = {};
  let apiKeySet = false;

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = (req.url ?? "/").slice(4);

    if (method === "GET" && url === "/projects/demo/router/stream") {
      streamRes = res;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(
        `event: snapshot\ndata: ${JSON.stringify({
          view: { conversation: { id: 1 }, entries: [], docs: { "pi.live": {} } },
        })}\n\n`,
      );
      req.on("close", () => res.end());
      return;
    }
    if (method === "POST" && url === "/projects/demo/router/messages") {
      const body = await readHttpJson(req);
      actions.push(`send:${body.text}`);
      writeHttpJson(res, 202, { ok: true });
      if (streamRes && !streamRes.writableEnded) {
        const ops = [
          [
            "s",
            ["entries"],
            [
              {
                id: 1,
                conversationId: 1,
                kind: "pi.assistant",
                model: [{ role: "assistant", content: [{ type: "text", text: "Echoed reply!" }] }],
              },
            ],
          ],
        ];
        streamRes.write(`event: patch\ndata: ${JSON.stringify({ ops, retired: false })}\n\n`);
      }
      return;
    }
    if (method === "POST" && url === "/projects/demo/router/pause") {
      actions.push("pause");
      writeHttpJson(res, 200, { ok: true });
      return;
    }
    if (method === "POST" && url === "/projects/demo/router/retry") {
      actions.push("retry");
      writeHttpJson(res, 409, { code: "invalid_action", message: "Router is idle" });
      return;
    }
    if (method === "POST" && url === "/projects/demo/router/compact") {
      actions.push("compact");
      writeHttpJson(res, 202, { ok: true });
      return;
    }
    if (method === "GET" && url === "/projects/demo/state") {
      writeHttpJson(res, 200, {
        projectId: "demo",
        version: 2,
        router: { activity: "idle" },
        tickets: [],
        inbox: [],
      });
      return;
    }
    if (method === "PUT" && url === "/providers/openai/auth/api-key") {
      apiKeySet = true;
      writeHttpJson(res, 200, { ok: true });
      return;
    }
    if (method === "PATCH" && url === "/settings") {
      const body = await readHttpJson(req);
      settings = { ...settings, ...body };
      writeHttpJson(res, 200, settings);
      return;
    }
    if (method === "GET" && url === "/ready") {
      writeHttpJson(res, 200, { ready: apiKeySet, issues: [] });
      return;
    }
    writeHttpJson(res, 404, { code: "not_found", message: `Unhandled ${method} ${url}` });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new EeveeClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    token: "test-token",
  });

  try {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    let err = "";
    stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });

    const waitText = async (getText: () => string, needle: string) => {
      const deadline = Date.now() + 2000;
      while (!getText().includes(needle)) {
        if (Date.now() > deadline)
          throw new Error(`Timed out waiting for ${needle} in ${getText()}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const chatPromise = runChatSession({
      client,
      projectId: "demo",
      streams: { stdin, stdout, stderr, isTTY: false },
    });

    await waitText(() => out, "Connected to project demo");
    stdin.write("hello router\n");
    await waitText(() => out, "Echoed reply!");
    stdin.write("/pause\n");
    await waitText(() => out, "Paused router.");
    stdin.write("/retry\n");
    await waitText(() => err, "[invalid_action] Router is idle");
    stdin.write("/compact focus on tests\n");
    await waitText(() => out, "Compaction requested.");
    stdin.write("/state\n");
    await waitText(() => out, "Project demo (state v2)");
    stdin.write("/inbox\n");
    await waitText(() => out, "No pending inbox items.");
    stdin.write("/exit\n");

    const code = await chatPromise;
    assert.equal(code, EXIT_OK);
    assert.deepEqual(actions, ["send:hello router", "pause", "retry", "compact"]);

    const setupResult = await runSetup({
      client,
      flags: {
        provider: "openai",
        apiKeyEnv: "TEST_OPENAI_KEY",
        routerModel: "openai/gpt-4o",
        workerModel: "openai/gpt-4o",
      },
      env: { TEST_OPENAI_KEY: "sk-test" },
      signal: new AbortController().signal,
    });
    assert.equal(setupResult.provider?.id, "openai");
    assert.equal(setupResult.provider?.authMethod, "api_key");
    assert.equal(setupResult.readiness.ready, true);
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("ev inbox supports --text and parent/subcommand flag placement, and ev doctor exits 1 when engine unreachable", async () => {
  const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = (req.url ?? "/").slice(4);
    if (method === "GET" && url === "/projects/demo/state") {
      writeHttpJson(res, 200, {
        projectId: "demo",
        version: 1,
        router: { activity: "idle" },
        tickets: [],
        inbox: [
          {
            id: "inb-1",
            kind: "question",
            status: "pending",
            payload: { kind: "question", items: [{ question: "Port?" }] },
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: "inb-2",
            kind: "review",
            status: "pending",
            payload: { kind: "review", summary: "Ship?" },
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      });
      return;
    }
    if (method === "POST" && url === "/projects/demo/inbox/inb-1/answer") {
      const body = await readHttpJson(req);
      calls.push({ method, url, body });
      writeHttpJson(res, 200, {
        item: {
          id: "inb-1",
          kind: "question",
          status: "answered",
          payload: { kind: "question", items: [{ question: "Port?" }], answers: body.answers },
          createdAt: 1,
          updatedAt: 2,
        },
      });
      return;
    }
    if (method === "POST" && url === "/projects/demo/inbox/inb-2/answer") {
      const body = await readHttpJson(req);
      calls.push({ method, url, body });
      writeHttpJson(res, 200, {
        item: {
          id: "inb-2",
          kind: "review",
          status: "answered",
          payload: { kind: "review", summary: "Ship?", response: body.response },
          createdAt: 1,
          updatedAt: 2,
        },
      });
      return;
    }
    if (method === "POST" && url === "/projects/demo/inbox/inb-2/dismiss") {
      calls.push({ method, url });
      writeHttpJson(res, 200, {
        item: {
          id: "inb-2",
          kind: "review",
          status: "dismissed",
          payload: { kind: "review", summary: "Ship?" },
          createdAt: 1,
          updatedAt: 2,
        },
      });
      return;
    }
    writeHttpJson(res, 404, { code: "not_found", message: `Unhandled ${method} ${url}` });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env: NodeJS.ProcessEnv = {
    EEVEE_HOME: "/tmp/eevee-cli-inbox-unit",
    EEVEE_URL: `http://127.0.0.1:${address.port}`,
    EEVEE_TOKEN: "test-token",
  };

  try {
    const ansQuestion = await runCliSubprocess(
      ["inbox", "answer", "inb-1", "--text", "8080", "-p", "demo", "--json"],
      env,
    );
    assert.equal(ansQuestion.code, 0, ansQuestion.stderr);
    assert.deepEqual(calls.at(-1), {
      method: "POST",
      url: "/projects/demo/inbox/inb-1/answer",
      body: { answers: ["8080"] },
    });
    assert.equal(JSON.parse(ansQuestion.stdout).item.status, "answered");

    const ansReview = await runCliSubprocess(
      ["inbox", "answer", "inb-2", "--text", "Looks good", "-p", "demo", "--json"],
      env,
    );
    assert.equal(ansReview.code, 0, ansReview.stderr);
    assert.deepEqual(calls.at(-1), {
      method: "POST",
      url: "/projects/demo/inbox/inb-2/answer",
      body: { response: "Looks good" },
    });

    const dismissParentFlag = await runCliSubprocess(
      ["inbox", "-p", "demo", "--json", "dismiss", "inb-2"],
      env,
    );
    assert.equal(dismissParentFlag.code, 0, dismissParentFlag.stderr);
    assert.equal(JSON.parse(dismissParentFlag.stdout).item.status, "dismissed");

    const unreachable = await runCliSubprocess(["doctor", "--json"], {
      EEVEE_HOME: "/tmp/eevee-cli-nonexistent-home-for-doctor",
      EEVEE_URL: "",
      EEVEE_TOKEN: "",
    });
    assert.equal(unreachable.code, 1);
    const parsed = JSON.parse(unreachable.stdout) as {
      ready: boolean;
      reachable: boolean;
      issues: Array<{ area: string; code: string }>;
    };
    assert.equal(parsed.ready, false);
    assert.equal(parsed.reachable, false);
    assert.equal(parsed.issues[0]?.area, "engine");
    assert.equal(parsed.issues[0]?.code, "engine_unreachable");
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("runSetup drives interactive TTY setup end-to-end", async () => {
  let savedKey = "";
  let savedModels: Record<string, unknown> = {};
  let createdWorkspace = "";

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = (req.url ?? "/").slice(4);
    if (method === "GET" && url === "/providers") {
      writeHttpJson(res, 200, {
        providers: [
          {
            id: "openai",
            name: "OpenAI",
            authMethods: { apiKey: true, apiKeyLogin: false, oauth: false },
            configured: false,
            modelCount: 1,
          },
        ],
      });
      return;
    }
    if (method === "GET" && url === "/settings") {
      writeHttpJson(res, 200, {});
      return;
    }
    if (method === "GET" && url === "/projects") {
      writeHttpJson(res, 200, { projects: [] });
      return;
    }
    if (method === "PUT" && url === "/providers/openai/auth/api-key") {
      const body = await readHttpJson(req);
      savedKey = String(body.key ?? "");
      writeHttpJson(res, 200, { ok: true });
      return;
    }
    if (method === "GET" && url.startsWith("/models")) {
      writeHttpJson(res, 200, {
        models: [
          {
            provider: "openai",
            id: "gpt-4o",
            name: "GPT-4o",
            api: "openai-responses",
            reasoning: false,
            contextWindow: 128_000,
            maxTokens: 16_384,
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
            available: true,
          },
        ],
      });
      return;
    }
    if (method === "PATCH" && url === "/settings") {
      const body = await readHttpJson(req);
      savedModels = (body.models as Record<string, unknown>) ?? {};
      writeHttpJson(res, 200, { models: savedModels });
      return;
    }
    if (method === "POST" && url === "/projects") {
      const body = await readHttpJson(req);
      const workspaces = (body.workspaces as string[]) ?? [];
      createdWorkspace = workspaces[0] ?? "";
      writeHttpJson(res, 201, {
        project: {
          id: "demo",
          title: String(body.title ?? "Demo"),
          workspaces,
          createdAt: 1,
          updatedAt: 1,
        },
      });
      return;
    }
    if (method === "GET" && url === "/ready") {
      writeHttpJson(res, 200, { ready: true, issues: [] });
      return;
    }
    writeHttpJson(res, 404, { code: "not_found", message: `Unhandled ${method} ${url}` });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new EeveeClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    token: "test-token",
  });

  try {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let out = "";
    stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    const waitOut = async (needle: string) => {
      const deadline = Date.now() + 2000;
      while (!out.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${needle} in ${out}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const wsDir = resolve("/tmp/setup-interactive-ws");
    const setupPromise = runSetup({
      client,
      flags: {},
      env: {},
      signal: new AbortController().signal,
      streams: { stdin, stdout, stderr: new PassThrough(), isTTY: true },
      cwd: wsDir,
    });

    await waitOut("Provider ID to authenticate");
    stdin.write("openai\n");
    await waitOut("Enter API key for OpenAI:");
    stdin.write("sk-interactive-secret\n");
    await waitOut("Default Router model");
    stdin.write("\n");
    await waitOut("Default Worker model");
    stdin.write("\n");
    await waitOut("Initial project workspace directory");
    stdin.write("\n");
    await waitOut("Project title (optional):");
    stdin.write("Interactive Demo\n");

    const result = await setupPromise;
    assert.equal(savedKey, "sk-interactive-secret");
    assert.equal(out.includes("sk-interactive-secret"), false);
    assert.deepEqual(savedModels, {
      router: { provider: "openai", modelId: "gpt-4o" },
      worker: { provider: "openai", modelId: "gpt-4o" },
    });
    assert.equal(createdWorkspace, wsDir);
    assert.equal(result.project?.title, "Interactive Demo");
    assert.equal(result.readiness.ready, true);
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("CLI hardening: provider probe/test and models refresh/reload exit non-zero on partial or full failures", async () => {
  let probeOk = false;
  let smokeResult = {
    ok: true,
    ttftMs: 50,
    totalMs: 120,
    sawReasoning: false,
    sawToolCall: false,
    replyPreview: "hello without tool",
  };
  let refreshErrors: Record<string, string> = {};
  let reloadDiagnostics: Array<{ path: string; message: string; line?: number }> = [];

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = (req.url ?? "/").slice(4);

    if (method === "POST" && url === "/providers/custom/probe") {
      await readHttpJson(req);
      writeHttpJson(res, 200, {
        ok: probeOk,
        catalogUrl: "http://127.0.0.1:8000/v1/models",
        truncated: false,
        models: probeOk ? [{ id: "m1", exists: false }] : [],
        ...(probeOk ? {} : { error: "Connection refused" }),
      });
      return;
    }
    if (method === "POST" && url === "/providers/custom/models/m1/test") {
      await readHttpJson(req);
      writeHttpJson(res, 200, smokeResult);
      return;
    }
    if (method === "POST" && url === "/models/refresh") {
      await readHttpJson(req);
      writeHttpJson(res, 200, { refreshed: true, errors: refreshErrors });
      return;
    }
    if (method === "POST" && url === "/models/reload") {
      writeHttpJson(res, 200, {
        reloaded: true,
        providerCount: 1,
        modelCount: 2,
        diagnostics: reloadDiagnostics,
      });
      return;
    }
    writeHttpJson(res, 404, { code: "not_found", message: `Unhandled ${method} ${url}` });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env: NodeJS.ProcessEnv = {
    EEVEE_HOME: "/tmp/eevee-cli-hardening-exit-codes",
    EEVEE_URL: `http://127.0.0.1:${address.port}`,
    EEVEE_TOKEN: "test-token",
  };

  try {
    probeOk = false;
    const probeFail = await runCliSubprocess(["provider", "probe", "custom"], env);
    assert.equal(probeFail.code, 1);
    assert.ok(probeFail.stdout.includes("Probe failed: Connection refused"));

    probeOk = true;
    const probePass = await runCliSubprocess(["provider", "probe", "custom"], env);
    assert.equal(probePass.code, 0, probePass.stderr);
    assert.ok(probePass.stdout.includes("Probe succeeded: 1 model(s) discovered"));

    smokeResult = {
      ok: true,
      ttftMs: 50,
      totalMs: 120,
      sawReasoning: false,
      sawToolCall: false,
      replyPreview: "hello without tool",
    };
    const smokeNoToolsFlag = await runCliSubprocess(["provider", "test", "custom", "m1"], env);
    assert.equal(smokeNoToolsFlag.code, 0, smokeNoToolsFlag.stderr);
    assert.ok(smokeNoToolsFlag.stdout.includes("Smoke test passed"));

    const smokeToolsPartialFail = await runCliSubprocess(
      ["provider", "test", "custom", "m1", "--tools"],
      env,
    );
    assert.equal(smokeToolsPartialFail.code, 1);
    assert.ok(smokeToolsPartialFail.stdout.includes("Smoke test failed"));
    assert.ok(smokeToolsPartialFail.stdout.includes("Tool check: requested (--tools)"));

    smokeResult = { ...smokeResult, sawToolCall: true };
    const smokeToolsPass = await runCliSubprocess(
      ["provider", "test", "custom", "m1", "--tools"],
      env,
    );
    assert.equal(smokeToolsPass.code, 0, smokeToolsPass.stderr);
    assert.ok(smokeToolsPass.stdout.includes("Smoke test passed"));

    refreshErrors = { openai: "HTTP 502" };
    const refreshPartialFail = await runCliSubprocess(["models", "refresh"], env);
    assert.equal(refreshPartialFail.code, 1);
    assert.ok(refreshPartialFail.stdout.includes("- openai: HTTP 502"));

    refreshErrors = {};
    const refreshOk = await runCliSubprocess(["models", "refresh"], env);
    assert.equal(refreshOk.code, 0, refreshOk.stderr);
    assert.ok(refreshOk.stdout.includes("Refreshed models."));

    reloadDiagnostics = [{ path: "providers.broken.api", message: "unsupported api", line: 7 }];
    const reloadPartialFail = await runCliSubprocess(["models", "reload"], env);
    assert.equal(reloadPartialFail.code, 1);
    assert.ok(reloadPartialFail.stdout.includes("- providers.broken.api:7: unsupported api"));

    reloadDiagnostics = [];
    const reloadOk = await runCliSubprocess(["models", "reload"], env);
    assert.equal(reloadOk.code, 0, reloadOk.stderr);
    assert.ok(reloadOk.stdout.includes("Reloaded models.json: 1 provider(s), 2 model(s)"));
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("CLI hardening: config export defaults to redacted and supports --include-secrets", async () => {
  const seenUrls: string[] = [];
  const server = createServer((req, res) => {
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    if (method === "GET" && rawUrl.startsWith("/api/config/export")) {
      seenUrls.push(rawUrl);
      const includeSecrets = new URL(rawUrl, "http://127.0.0.1").searchParams.get("includeSecrets");
      writeHttpJson(res, 200, {
        version: 1,
        settings: {},
        modelProfiles: { profiles: [] },
        mcpServers: {},
        modelsConfig: {
          providers: {
            custom: {
              apiKey: includeSecrets === "true" ? "sk-real-secret" : "[REDACTED]",
            },
          },
        },
      });
      return;
    }
    writeHttpJson(res, 404, { code: "not_found", message: `Unhandled ${method} ${rawUrl}` });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env: NodeJS.ProcessEnv = {
    EEVEE_HOME: "/tmp/eevee-cli-hardening-config-export",
    EEVEE_URL: `http://127.0.0.1:${address.port}`,
    EEVEE_TOKEN: "test-token",
  };

  try {
    const redactedRes = await runCliSubprocess(["config", "export"], env);
    assert.equal(redactedRes.code, 0, redactedRes.stderr);
    assert.equal(seenUrls.at(-1), "/api/config/export");
    const redactedBundle = JSON.parse(redactedRes.stdout) as {
      modelsConfig: { providers: { custom: { apiKey: string } } };
    };
    assert.equal(redactedBundle.modelsConfig.providers.custom.apiKey, "[REDACTED]");

    const secretsRes = await runCliSubprocess(["config", "export", "--include-secrets"], env);
    assert.equal(secretsRes.code, 0, secretsRes.stderr);
    assert.equal(seenUrls.at(-1), "/api/config/export?includeSecrets=true");
    const secretsBundle = JSON.parse(secretsRes.stdout) as {
      modelsConfig: { providers: { custom: { apiKey: string } } };
    };
    assert.equal(secretsBundle.modelsConfig.providers.custom.apiKey, "sk-real-secret");
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("CLI hardening: provider update and remove surface affectedRoles warnings", async () => {
  assert.equal(formatAffectedRoles(undefined), "");
  assert.equal(formatAffectedRoles([]), "");
  assert.equal(appendAffectedRoles("Base output", []), "Base output");
  const sampleAffected = [
    {
      role: "router" as const,
      target: "settings.models.router",
      provider: "custom",
      modelId: "m1",
      message: 'Router model uses updated provider "custom" (custom/m1)',
    },
    {
      role: "profile" as const,
      target: "profile:fast",
      provider: "custom",
      modelId: "m1",
      message: 'Profile "fast" references custom/m1, which is no longer available',
    },
  ];
  assert.equal(
    formatAffectedRoles(sampleAffected),
    [
      "Affected roles:",
      '  - router: Router model uses updated provider "custom" (custom/m1)',
      '  - profile: Profile "fast" references custom/m1, which is no longer available',
    ].join("\n"),
  );

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = (req.url ?? "/").slice(4);
    if (method === "PATCH" && url === "/providers/custom") {
      await readHttpJson(req);
      writeHttpJson(res, 200, {
        provider: {
          id: "custom",
          name: "Custom Updated",
          kind: "custom",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9000/v1",
          authMethods: { apiKey: true, apiKeyLogin: false, oauth: false },
          configured: true,
          modelCount: 0,
          models: [],
        },
        affectedRoles: [sampleAffected[0]],
      });
      return;
    }
    if (method === "DELETE" && url === "/providers/custom") {
      writeHttpJson(res, 200, {
        ok: true,
        affectedRoles: [sampleAffected[1]],
      });
      return;
    }
    writeHttpJson(res, 404, { code: "not_found", message: `Unhandled ${method} ${url}` });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env: NodeJS.ProcessEnv = {
    EEVEE_HOME: "/tmp/eevee-cli-hardening-affected-roles",
    EEVEE_URL: `http://127.0.0.1:${address.port}`,
    EEVEE_TOKEN: "test-token",
  };

  try {
    const updateRes = await runCliSubprocess(
      ["provider", "update", "custom", "--name", "Custom Updated"],
      env,
    );
    assert.equal(updateRes.code, 0, updateRes.stderr);
    assert.ok(updateRes.stdout.includes("custom\tCustom Updated"));
    assert.ok(updateRes.stdout.includes("Affected roles:"));
    assert.ok(
      updateRes.stdout.includes(
        '  - router: Router model uses updated provider "custom" (custom/m1)',
      ),
    );

    const removeRes = await runCliSubprocess(["provider", "remove", "custom"], env);
    assert.equal(removeRes.code, 0, removeRes.stderr);
    assert.ok(removeRes.stdout.includes("Removed provider custom"));
    assert.ok(removeRes.stdout.includes("Affected roles:"));
    assert.ok(
      removeRes.stdout.includes(
        '  - profile: Profile "fast" references custom/m1, which is no longer available',
      ),
    );
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("CLI hardening: ev doctor renders Dreamer activation state and reason with fallback", () => {
  const report = formatDoctorReport({
    ready: true,
    reachable: true,
    daemon: { status: "running", enginePid: 42, url: "http://127.0.0.1:7788", restartCount: 0 },
    issues: [],
    diagnostics: {
      uptimeMs: 12_000,
      dataDir: "/tmp/eevee",
      projects: [
        {
          id: "alpha",
          title: "Alpha",
          state: "active",
          activeTickets: 1,
          totalTickets: 3,
          pendingInbox: 0,
          dreamerRunning: false,
          dreamer: {
            active: false,
            running: false,
            state: "disabled",
            reason: "No dreamer model configured",
          },
        },
        {
          id: "beta",
          title: "Beta",
          state: "active",
          activeTickets: 0,
          totalTickets: 1,
          pendingInbox: 0,
          dreamerRunning: true,
          dreamer: {
            active: true,
            running: true,
            state: "running",
            reason: "Dreamer processing 1 in-flight, 2 queued",
            modelKey: "mock/dreamer-model",
            inFlight: 1,
            queued: 2,
            retrying: 0,
          },
        },
        {
          id: "legacy",
          title: "Legacy",
          state: "hibernated",
          dreamerRunning: false,
        },
      ],
      recentLogs: [],
    },
  });

  assert.ok(
    report.includes(
      "alpha (Alpha) [active] — activeTickets=1, totalTickets=3, pendingInbox=0, dreamer: disabled (No dreamer model configured)",
    ),
  );
  assert.ok(
    report.includes(
      "beta (Beta) [active] — activeTickets=0, totalTickets=1, pendingInbox=0, dreamer: running (Dreamer processing 1 in-flight, 2 queued)",
    ),
  );
  assert.ok(
    report.includes(
      "legacy (Legacy) [hibernated] — activeTickets=0, totalTickets=0, pendingInbox=0, dreamerRunning=false",
    ),
  );
});

test("CLI hardening: ConversationWatchRenderer renders pi.tool-result entry.data.diagnostics without double-printing", () => {
  const out: string[] = [];
  const renderer = new ConversationWatchRenderer((chunk) => out.push(chunk));

  renderer.onSnapshot({
    conversation: { id: 1 },
    entries: [
      {
        id: 1,
        conversationId: 1,
        kind: "pi.tool-result",
        model: [{ role: "toolResult", toolName: "ls", content: "a.ts\nb.ts" }],
        data: {
          diagnostics: [
            { severity: "warn", message: "Output truncated to 500 entries", code: "truncated" },
            { severity: "info", message: "Skipped hidden symlink" },
          ],
        },
      },
      {
        id: 2,
        conversationId: 1,
        kind: "pi.tool-result",
        model: [{ role: "toolResult", toolName: "read", content: "plain output" }],
        data: { diagnostics: [] },
      },
      {
        id: 3,
        conversationId: 1,
        kind: "pi.tool-result",
        model: [{ role: "toolResult", toolName: "bash", content: "no data field" }],
      },
    ],
    docs: { "pi.live": {} },
  });

  assert.equal(
    out.join(""),
    [
      "[toolResult:ls] a.ts\nb.ts",
      "[diagnostic:warn] Output truncated to 500 entries",
      "[diagnostic:info] Skipped hidden symlink",
      "[toolResult:read] plain output",
      "[toolResult:bash] no data field",
      "",
    ].join("\n"),
  );
});
