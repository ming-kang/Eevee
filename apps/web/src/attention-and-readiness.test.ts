import assert from "node:assert/strict";
import { test } from "node:test";
import { type ProjectActivitySummary, ProjectId, type ReadinessIssue } from "@eevee/protocol";
import { attentionBadge, attentionEvents, attentionTitle } from "./attention.ts";
import { otherProjectsAttention } from "./project-activity.ts";
import { readinessAttention } from "./readiness-core.ts";
import { projectA, projectB } from "./test-projects.ts";

const projectC = ProjectId.parse("p-33333333-3333-4333-8333-333333333333");
const projectD = ProjectId.parse("p-44444444-4444-4444-8444-444444444444");
const summary = (
  projectId: ProjectId,
  pendingQuestionCount = 0,
  runningTicketCount = 0,
  stuckTicketCount = 0,
): ProjectActivitySummary => ({
  projectId,
  routerActivity: "idle",
  runningTicketCount,
  pendingQuestionCount,
  stuckTicketCount,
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
  assert.equal(attentionTitle(0, undefined, "Aurora"), "Aurora · Eevee");
  assert.equal(attentionTitle(2, "Fix export", "Aurora"), "(2) Fix export · Aurora");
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

const workerAuth = {
  area: "auth",
  role: "worker",
  provider: "private",
  code: "provider_unauthenticated",
  message: "Sign in.",
} satisfies ReadinessIssue;

test("a Worker sign-in warning does not block the Router, even before a workspace warning", () => {
  const attention = readinessAttention({
    ready: false,
    issues: [workerAuth, { area: "workspace", code: "workspace_missing", message: "Gone." }],
  });
  assert.equal(attention?.section, "providers");
  assert.equal(attention?.extra, 1);
  assert.equal(attention?.router, undefined);
});

test("the composer gets the Router's own sign-in even when the global warning is different", () => {
  const attention = readinessAttention({
    ready: false,
    issues: [
      { area: "engine", code: "recovery_failed", message: "Recovery failed." },
      workerAuth,
      { ...workerAuth, role: "router", provider: "chat" },
    ],
  });
  assert.equal(attention?.summary, "The engine could not recover a project.");
  assert.deepEqual(attention?.router, {
    summary: "The model provider needs authentication.",
    section: "providers",
    provider: "chat",
  });
});

test("readiness ignores a ready report and transient engine recovery", () => {
  assert.equal(readinessAttention(undefined), undefined);
  assert.equal(readinessAttention({ ready: true, issues: [] }), undefined);
  assert.equal(
    readinessAttention({
      ready: false,
      issues: [{ code: "recovery_pending", area: "engine", message: "Recovering." }],
    }),
    undefined,
  );
});

test("Settings and a blocked draft point to providers only after confirming an empty catalog", () => {
  const issue: ReadinessIssue = {
    area: "router_model",
    code: "model_unconfigured",
    message: "No Router model.",
  };
  const report = { ready: false, issues: [issue] };
  assert.equal(readinessAttention(report)?.section, "models");
  const attention = readinessAttention(report, []);
  assert.equal(attention?.section, "providers");
  assert.deepEqual(attention?.router, {
    summary: "No models are available.",
    section: "providers",
  });
});

test("the Router setup action distinguishes missing models from missing providers", () => {
  for (const [code, section] of [
    ["model_unconfigured", "models"],
    ["model_unavailable", "models"],
    ["model_provider_missing", "providers"],
  ] as const) {
    const attention = readinessAttention({
      ready: false,
      issues: [
        { area: "workspace", code: "workspace_missing", message: "Unavailable." },
        { area: "router_model", code, message: "Not configured." },
      ],
    });
    assert.equal(attention?.router?.section, section);
  }
});

test("other projects report pending questions and stuck tickets apart, never the current project", () => {
  const projects = [{ id: projectA }, { id: projectB }, { id: projectC }];
  const attention = (...summaries: ProjectActivitySummary[]) =>
    otherProjectsAttention(
      Object.fromEntries(summaries.map((item) => [item.projectId, item])),
      projects,
      projectA,
    );
  const question = "Pending question in another project";
  const stuck = "Failed or blocked ticket in another project";
  assert.equal(attention(summary(projectA, 1, 0, 1), summary(projectB, 0, 3)), undefined);
  assert.deepEqual(attention(summary(projectB, 1)), { tone: "question", labels: [question] });
  assert.deepEqual(attention(summary(projectC, 0, 0, 2)), { tone: "stuck", labels: [stuck] });
  assert.deepEqual(attention(summary(projectB, 0, 0, 1), summary(projectC, 1)), {
    tone: "question",
    labels: [question, stuck],
  });
});
