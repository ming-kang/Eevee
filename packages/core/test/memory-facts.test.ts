import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type ToolCall,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { sourceOf } from "@eevee/memory";
import { routerToolFacts } from "../src/extensions/router.ts";
import { openProject } from "../src/index.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";

const MODEL_ID = "faux-1";

function call(name: string, args: ToolCall["arguments"]): ToolCall {
  return { type: "toolCall", id: "c", name, arguments: args };
}

function result(text: string, isError = false): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: "c",
    toolName: "ticket",
    content: [{ type: "text", text }],
    isError,
    timestamp: 1,
  };
}

test("Router tools describe the object, action and confirmed state for memory", () => {
  const facts = (name: string, args: ToolCall["arguments"], text?: string, isError = false) =>
    routerToolFacts(call(name, args), text === undefined ? undefined : result(text, isError));

  assert.equal(facts("ticket", { action: "list" }, "- tk-1\n- tk-2"), "ticket list: 2 tickets");
  assert.equal(facts("ticket", { action: "list" }, "No tickets."), "ticket list: none");
  assert.equal(facts("ticket", { action: "list" }), "ticket list");
  assert.equal(
    facts(
      "ticket",
      { action: "read", ticketId: "tk-abcd1234" },
      "tk-abcd1234 | [review] Fix login | profile=default\n\nLong body",
    ),
    "ticket read tk-abcd1234 | [review] Fix login | profile=default",
  );
  assert.equal(
    facts(
      "ticket",
      { action: "update", title: "Fix login", body: "x".repeat(4000) },
      "Created draft tk-abcd1234 | [draft] Fix login | to-dos 0/2. Send it with action='send' to start its Worker.",
    ),
    "ticket create tk-abcd1234 | [draft] Fix login | to-dos 0/2",
  );
  assert.equal(
    facts("ticket", { action: "update" }, "title is required to create a Ticket.", true),
    "ticket create ?",
  );
  assert.equal(
    facts(
      "ticket",
      { action: "update", ticketId: "tk-abcd1234", status: "done", todos: [] },
      "Updated tk-abcd1234 | [done] Fix login",
    ),
    "ticket update tk-abcd1234 | [done] Fix login (todos, status=done)",
  );
  assert.equal(
    facts(
      "ticket",
      { action: "send", ticketId: "tk-abcd1234", message: "Use\nSQLite only" },
      "Unknown ticket tk-abcd1234",
      true,
    ),
    'ticket send tk-abcd1234: "Use SQLite only"',
  );

  assert.equal(facts("note", { action: "read", nodeId: "n-1" }), "note read today n-1");
  assert.equal(
    facts("note", { action: "search", query: "cache", todo: "todo" }, "- 2026-12-01 [ ] a {n-1}"),
    'note search "cache" todo=todo: 1 match',
  );
  assert.equal(
    facts(
      "note",
      { action: "edit", text: "- [ ] Buy milk" },
      "Added n-1a2b3c4d on 2026-12-12 (revision 5).",
    ),
    'note edit 2026-12-12: added n-1a2b3c4d "- [ ] Buy milk"',
  );
  assert.equal(
    facts("note", { action: "edit", date: "2026-12-11", nodeId: "n-9", remove: true }),
    "note edit 2026-12-11: remove n-9",
  );

  assert.equal(
    facts(
      "ask_user",
      {
        questions: JSON.stringify([
          { question: "Which database?", options: ["SQLite", { label: "Postgres" }] },
          { question: "Keep the cache?" },
        ]),
      },
      "Added your question to the Inbox.",
    ),
    "ask_user question: Which database? (SQLite / Postgres); Keep the cache? (awaiting the user)",
  );
  assert.equal(
    facts("ask_user", { summary: "Login fixed", ticketId: "tk-abcd1234" }),
    "ask_user review for tk-abcd1234: Login fixed",
  );
  assert.equal(facts("read", { path: "a.ts" }, "body"), undefined);
});

test("the Router's memory line describes its own tools", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-memory-facts-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const project = await openProject(new MemoryStorage(), {
    projectId: "memory-facts",
    config: createProjectConfigCell({
      workspaces: [dir],
      modelSlots: { router: { provider: faux.provider.id, modelId: MODEL_ID } },
    }),
    models: () => models,
    contextDirs: { globalDir: join(dir, "no-global") },
  });
  try {
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("ticket", { action: "update", title: "Fix login" }),
          fauxToolCall("ask_user", {
            questions: [{ question: "Which database?", options: [{ label: "SQLite" }] }],
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Drafted and asked."),
    ]);
    await project.router.send("Plan the login fix");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    await project.memory.dreamer.readable();
    const turn = project.memory.store.leaf(1);
    assert.ok(turn);
    assert.match(
      sourceOf(turn),
      /^assistant: ticket create tk-[a-z0-9]{8} \| \[draft\] Fix login; ask_user question: Which database\? \(SQLite\) \(awaiting the user\)$/,
    );
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true });
  }
});
