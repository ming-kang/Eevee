import assert from "node:assert/strict";
import { test } from "node:test";
import { BackgroundTaskId, type EntryModelMessagePayload, type LiveState } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { describeApiProblem, toActionProblem } from "./error-messages.ts";
import { translate } from "./i18n-core.ts";
import { shellHandoffProblem, shellHandoffTaskId } from "./shell-handoff.ts";
import { isToolStep, reduceTranscript, type ToolStep } from "./transcript.ts";

const taskId = BackgroundTaskId.from(12);
const details = {
  kind: "shell" as const,
  shell: "bash" as const,
  command: "echo hello && sleep 5",
  taskId,
  backgrounded: false,
};
const step = (patch: Partial<ToolStep> = {}): ToolStep => ({
  key: "call-1",
  name: "bash",
  status: "running",
  output: "hello\n",
  details,
  ...patch,
});

test("shellHandoffTaskId accepts only live, attached, foreground shell steps with a handoff task id", () => {
  for (const status of ["pending", "running", "sleeping", "waiting"] as const) {
    assert.equal(shellHandoffTaskId(step({ status }), true), taskId);
  }
  for (const shell of ["bash", "powershell"] as const) {
    assert.equal(
      shellHandoffTaskId(
        step({
          name: shell,
          details: { ...details, shell },
        }),
        true,
      ),
      taskId,
    );
  }

  assert.equal(shellHandoffTaskId(step(), false), undefined);
  for (const status of ["preparing", "done", "failed", "unpaired"] as const) {
    assert.equal(shellHandoffTaskId(step({ status }), true), undefined);
  }
  for (const candidate of [
    step({ name: "read", details: { ...details } }),
    step({ details: { ...details, kind: "grep" } }),
    step({ details: { ...details, shell: "powershell" } }),
    step({ details: { ...details, backgrounded: true } }),
    step({ details: { ...details, backgrounded: undefined } }),
    step({ details: { ...details, taskId: undefined } }),
    step({ details: { ...details, taskId: "task-0" } }),
    step({ details: { ...details, command: undefined } }),
    step({ details: { kind: "shell", shell: "bash", command: "sleep 5" } }),
    step({ details: undefined }),
    step({ args: { command: "sleep 5", async: true } }),
  ]) {
    assert.equal(shellHandoffTaskId(candidate, true), undefined);
  }
});

test("live shell details from ToolSlot reach the live tool step, while settled and nested callers stay ineligible", () => {
  const message: EntryModelMessagePayload = {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "call-1",
        name: "bash",
        arguments: { command: details.command },
      },
    ],
  };
  const entries = [{ id: 1, conversationId: 1, kind: "pi.assistant", model: [message] }];
  const live = {
    run: { taskId: 1, inputs: [], turns: 0 },
    tools: [{ callId: "call-1", name: "bash", status: "running", details }],
  } as unknown as LiveState;

  const rows = reduceTranscript(entries, live);
  const worked = rows.find((row) => row.kind === "worked");
  assert.ok(worked?.kind === "worked");
  assert.equal(worked.live, true);
  const liveStep = worked.steps.find(isToolStep);
  assert.ok(liveStep);
  assert.equal(liveStep.details, details);
  assert.equal(shellHandoffTaskId(liveStep, worked.live), taskId);

  const settled = reduceTranscript([
    ...entries,
    {
      id: 2,
      conversationId: 1,
      kind: "pi.toolResult",
      model: [
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "bash",
          content: [{ type: "text", text: "done" }],
          details: { ...details, backgrounded: true },
        },
      ],
    },
  ]);
  const settledWorked = settled.find((row) => row.kind === "worked");
  assert.ok(settledWorked?.kind === "worked");
  const settledStep = settledWorked.steps.find(isToolStep);
  assert.ok(settledStep);
  assert.equal(shellHandoffTaskId(settledStep, settledWorked.live), undefined);

  assert.equal(shellHandoffTaskId(liveStep, false), undefined);

  const nestedLive = {
    run: { taskId: 1, inputs: [], turns: 0 },
    tools: [{ callId: "code-1", name: "codemode", status: "running" }],
    nestedTools: [
      {
        callId: "code-1/0",
        parentCallId: "code-1",
        parentTaskId: 1,
        taskId: 2,
        name: "bash",
        status: "running",
        arguments: { command: details.command },
        details,
      },
    ],
  } as unknown as LiveState;
  const nestedEntries = [
    {
      id: 1,
      conversationId: 1,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "code-1",
              name: "codemode",
              arguments: { code: "await bash()" },
            },
          ],
        } as EntryModelMessagePayload,
      ],
    },
  ];
  const nestedRows = reduceTranscript(nestedEntries, nestedLive);
  const nestedWorked = nestedRows.find((row) => row.kind === "worked");
  assert.ok(nestedWorked?.kind === "worked");
  const parent = nestedWorked.steps.find(isToolStep);
  const child = parent?.children?.[0];
  assert.ok(child);
  assert.equal(child.details, details);
  assert.equal(shellHandoffTaskId(child, true), taskId);
  assert.equal(shellHandoffTaskId(child, false), undefined);
});

test("handoff errors explain terminal/already-handed-off races in both locales and preserve technical detail", () => {
  const problem = toActionProblem(
    new EeveeApiError(409, {
      code: "task_not_running",
      message: "task already backgrounded",
    }),
  );
  const mapped = shellHandoffProblem(problem);
  assert.ok(mapped);
  assert.equal(mapped.code, "task_not_running");
  assert.equal(
    translate("en", mapped.text),
    "The command has already finished or moved to the background.",
  );
  const zh = translate("zh-CN", mapped.text);
  assert.notEqual(zh, mapped.text);
  assert.notEqual(zh, translate("en", mapped.text));

  const missing = describeApiProblem({ code: "task_not_found", message: "missing" });
  const missingRace = shellHandoffProblem(missing);
  assert.ok(missingRace);
  assert.notEqual(missingRace.text, missing.text);
  assert.notEqual(translate("zh-CN", missingRace.text), missingRace.text);

  const invalid = describeApiProblem({ code: "invalid_request", message: "bad" });
  assert.equal(shellHandoffProblem(invalid), invalid);
});
