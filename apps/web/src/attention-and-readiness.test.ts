import assert from "node:assert/strict";
import { test } from "node:test";
import { type ProjectActivitySummary, ProjectId } from "@eevee/protocol";
import { attentionBadge, attentionEvents, attentionTitle } from "./attention.ts";
import { readinessAttention } from "./readiness-core.ts";
import { projectA, projectB } from "./test-projects.ts";

const projectC = ProjectId.parse("p-33333333-3333-4333-8333-333333333333");
const projectD = ProjectId.parse("p-44444444-4444-4444-8444-444444444444");
const summary = (
  projectId: ProjectId,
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
    attentionBadge({
      [projectA]: summary(projectA, 2),
      [projectB]: summary(projectB, 0, 3),
      [projectC]: summary(projectC, 1),
    }),
    3,
  );
  assert.equal(attentionTitle(0), "Eevee");
  assert.equal(attentionTitle(2), "(2) Eevee");
});

test("events fire on new questions, Router replies and failures, never for a first snapshot", () => {
  const before = {
    [projectA]: summary(projectA, 0, 2, 0),
    [projectB]: summary(projectB, 1, 0, 0),
    [projectD]: summary(projectD, 0, 1, 0),
  };
  assert.deepEqual(attentionEvents({}, before), []);
  const after = {
    [projectA]: { ...summary(projectA, 2, 1, 0), lastRouterReplyAt: 100 },
    [projectB]: { ...summary(projectB, 1, 0, 1), routerActivity: "failed" as const },
    [projectC]: summary(projectC, 3),
    [projectD]: { ...summary(projectD, 0, 0, 0), lastRouterReplyAt: 200 },
  };
  assert.deepEqual(attentionEvents(before, after), [
    { kind: "question", projectId: projectA, count: 2 },
    { kind: "router-failed", projectId: projectB },
    { kind: "router-reply", projectId: projectD },
  ]);
  assert.deepEqual(attentionEvents(after, after), []);
});

test("a drop in running work is not evidence of delivery", () => {
  assert.deepEqual(
    attentionEvents(
      { [projectA]: summary(projectA, 0, 2) },
      { [projectA]: summary(projectA, 0, 1) },
    ),
    [],
  );
});

const projects = [{ id: projectA }];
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
    {
      ready: false,
      issues: [issue("workspace_missing", "workspace", `Project "${projectA}": gone`)],
    },
    projects,
  );
  assert.equal(workspace?.blocksRouter, false);
  assert.deepEqual(workspace?.target, { kind: "project", projectId: projectA });
});
