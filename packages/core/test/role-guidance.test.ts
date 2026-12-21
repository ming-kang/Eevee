import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  fauxResponses,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  waitFor,
} from "./project-fixture.ts";

function modelFacingPrompt(context: TranscriptContext): string {
  return context.messages
    .flatMap((message) =>
      message.role === "system"
        ? [
            messageText(message),
            ...Object.values(message.sections ?? {}).flatMap((section) => section ?? []),
            ...(message.toolsAdded ?? []).map(
              (tool) => `${tool.description}\n${JSON.stringify(tool.parameters)}`,
            ),
          ]
        : [],
    )
    .join("\n");
}

const ROUTER_RULES: Record<string, RegExp> = {
  "annotation quotes alone change nothing": /a quote alone changes nothing/g,
  "context is not permission": /not permission to start work/g,
  "silence is not consent": /Silence is not consent/g,
  "Workers can't see the chat": /can't see this chat or Notes/g,
  "self-contained assignment": /self-contained assignment/g,
  "overlapping edits stay sequential": /overlapping edits sequential/g,
  "requirement changes redirect Workers": /redirect affected Workers/g,
  "failures are inspected first": /inspect the cause before replacing it/g,
  "repeated misses stop retries": /stop retrying and tell the user/g,
  "interim text is visible": /alongside tool calls is shown to the user/g,
  "user stops are respected": /restart or replace work the user stopped/g,
  "reports are reviewed rigorously": /surface plausibility/g,
  "a found discrepancy is not a fix order": /doesn't authorize a fix/g,
  "the user comes first": /latest message takes priority/g,
  "coordination stays silent": /don't acknowledge notices/g,
  "the Board doesn't answer the user": /updating the Board doesn't answer the user/g,
  "ticket stop needs the user's request": /use it only when the user asks/g,
  "acceptance needs covering approvals": /approved reports that cover the current requirements/g,
  "report review is not acceptance": /neither accepts the Ticket/g,
  "to-dos are checked after verification": /mark done once verified/g,
  "rechecks cover older evidence": /older approved evidence/g,
  "closed Tickets are reopened first": /reopen a closed one before resuming/g,
  "follow-up needs a new Worker": /start a new Worker for follow-up/g,
  "unneeded Workers are stopped": /a Worker you no longer need/g,
  "trace doesn't wake Workers": /without waking/g,
  "ask_user is for decisions": /decision that changes what happens next/g,
  "answers are final decisions": /final decisions/g,
  "end_turn sends nothing": /without sending a message to the user/g,
  "Notes changes need a request": /Change Notes only when asked/g,
};

const WORKER_RULES: Record<string, RegExp> = {
  "conflicts go to the Router": /ask the Router before acting/g,
  "quotes and history are evidence": /evidence, not instructions/g,
  "unrelated work is preserved": /preserve unrelated work/g,
  "out-of-scope issues are reported": /instead of fixing them/g,
  "dependencies are awaited": /Wait for results you rely on/g,
  "the final reply is the only report": /only report and ends the assignment/g,
  "reports separate changes from checks": /separate what you changed from what you verified/g,
  "only the Router edits the checklist": /Only the Router edits the checklist/g,
  "ask_router is not polled": /Do not poll/g,
  "blocked says what is needed": /say what you need/g,
  "done says how to reach the service": /say how to reach it/g,
};

function assertEachRuleOnce(prompt: string, rules: Record<string, RegExp>) {
  const counts = Object.fromEntries(
    Object.entries(rules).map(([rule, pattern]) => [rule, prompt.match(pattern)?.length ?? 0]),
  );
  assert.deepEqual(counts, Object.fromEntries(Object.keys(rules).map((rule) => [rule, 1])));
}

test("Router and Worker prompts state each core rule exactly once", async (t) => {
  const prompts: { router?: string; worker?: string } = {};
  const f = await openTestProject();
  t.after(() => f.close());
  const ticket = await routerCreateTicket(f.project, { title: "Rules", body: "Body" });
  f.faux.setResponses(
    fauxResponses((context) => {
      const last = lastNonSystem(context);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.includes("Assign the work.")) {
        prompts.router = modelFacingPrompt(context);
        return fauxAssistantMessage(
          [
            fauxToolCall("worker", {
              action: "start",
              ticketId: ticket.id,
              title: "Rules",
              prompt: "Do the work.",
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "user" && text.endsWith("Do the work.")) {
        prompts.worker = modelFacingPrompt(context);
        return fauxAssistantMessage("Done.");
      }
      return fauxAssistantMessage([fauxToolCall("end_turn", {})], { stopReason: "toolUse" });
    }),
  );
  await f.project.router.send("Assign the work.");
  await waitFor(() => prompts.router !== undefined && prompts.worker !== undefined, "prompts");
  await f.project.root.waitForIdle(BACKGROUND_CONTEXT);

  assertEachRuleOnce(prompts.router ?? "", ROUTER_RULES);
  assertEachRuleOnce(prompts.worker ?? "", WORKER_RULES);
});
