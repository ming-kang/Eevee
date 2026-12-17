import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectActivitySummary, ProjectSummary } from "@eevee/protocol";
import { attentionBadge, attentionEvents, attentionTitle } from "./attention.ts";
import { readinessAttention } from "./readiness-core.ts";

const summary = (
  projectId: string,
  pendingQuestionCount = 0,
  runningTicketCount = 0,
  failedCount = 0,
): ProjectActivitySummary => ({
  projectId,
  routerActivity: "idle",
  runningTicketCount,
  pendingQuestionCount,
  failedCount,
});

test("badge totals pending questions across projects and titles the document", () => {
  assert.equal(attentionBadge({}), 0);
  assert.equal(
    attentionBadge({ a: summary("a", 2), b: summary("b", 0, 3), c: summary("c", 1) }),
    3,
  );
  assert.equal(attentionTitle(0), "Eevee");
  assert.equal(attentionTitle(2), "(2) Eevee");
});

test("events fire on new questions, Router replies and failures, never for a first snapshot", () => {
  const before = { a: summary("a", 0, 2, 0), b: summary("b", 1, 0, 0), d: summary("d", 0, 1, 0) };
  assert.deepEqual(attentionEvents({}, before), []);
  const after = {
    a: { ...summary("a", 2, 1, 0), lastRouterReplyAt: 100 },
    b: { ...summary("b", 1, 0, 1), routerActivity: "failed" as const },
    c: summary("c", 3),
    d: { ...summary("d", 0, 0, 0), lastRouterReplyAt: 200 },
  };
  assert.deepEqual(attentionEvents(before, after), [
    { kind: "question", projectId: "a", count: 2 },
    { kind: "router-failed", projectId: "b" },
    { kind: "router-reply", projectId: "d" },
  ]);
  assert.deepEqual(attentionEvents(after, after), []);
});

test("a drop in running work is not evidence of delivery", () => {
  assert.deepEqual(attentionEvents({ p: summary("p", 0, 2) }, { p: summary("p", 0, 1) }), []);
});

const projects = [{ id: "alpha" }] as ProjectSummary[];
const issue = (code: string, area: string, message: string) => ({ code, area, message }) as never;

test("readiness ignores a ready report and transient engine recovery", () => {
  assert.equal(readinessAttention(undefined, projects), undefined);
  assert.equal(readinessAttention({ ready: true, issues: [] }, projects), undefined);
  assert.equal(
    readinessAttention(
      { ready: false, issues: [issue("recovery_pending", "engine", "Recovering.")] },
      projects,
    ),
    undefined,
  );
});

test("unconfigured Router model targets Models and blocks sending; Worker model does not block", () => {
  const attention = readinessAttention(
    {
      ready: false,
      issues: [
        issue("recovery_pending", "engine", "Recovering."),
        issue("router_model_unconfigured", "router_model", "No Router model."),
        issue("worker_model_unconfigured", "worker_model", "No Worker model."),
      ],
    },
    projects,
  );
  assert.deepEqual(attention, {
    summary: "Choose a default Router model.",
    detail: "No Router model.\nNo Worker model.",
    extra: 1,
    blocksRouter: true,
    target: { kind: "settings", section: "models" },
  });
});

test("missing provider/auth targets Providers; workspace issues target the project without blocking", () => {
  for (const [code, area] of [["router_provider_missing", "router_model"]] as const) {
    const attention = readinessAttention(
      { ready: false, issues: [issue(code, area, "Provider not configured.")] },
      projects,
    );
    assert.deepEqual(attention?.target, { kind: "settings", section: "providers" });
  }
  const workspace = readinessAttention(
    { ready: false, issues: [issue("workspace_missing", "workspace", 'Project "alpha": gone')] },
    projects,
  );
  assert.equal(workspace?.blocksRouter, false);
  assert.deepEqual(workspace?.target, { kind: "project", projectId: "alpha" });
});
