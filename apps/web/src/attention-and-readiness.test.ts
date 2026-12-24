import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ProjectActivitySummary,
  ProjectId,
  QuestionId,
  type ReadinessIssue,
} from "@eevee/protocol";
import { attentionBadge, attentionChannel, attentionEvents, attentionTitle } from "./attention.ts";
import { byAttention, otherProjectsAttention } from "./project-activity.ts";
import { problemsElsewhere, readinessAttention } from "./readiness-core.ts";
import { projectA, projectB } from "./test-projects.ts";

const projectC = ProjectId.parse("p-33333333-3333-4333-8333-333333333333");
const projectD = ProjectId.parse("p-44444444-4444-4444-8444-444444444444");
const summary = (
  projectId: ProjectId,
  pendingQuestionCount = 0,
  runningTicketCount = 0,
  blockedTicketCount = 0,
): ProjectActivitySummary => ({
  projectId,
  routerActivity: "idle",
  runningTicketCount,
  pendingQuestionCount,
  blockedTicketCount,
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

test("events carry the question or the opening of the reply they announce", () => {
  const question = { id: QuestionId.from(7), text: "Ship on Friday?" };
  const before = { [projectA]: summary(projectA), [projectB]: summary(projectB) };
  assert.deepEqual(
    attentionEvents(before, {
      [projectA]: { ...summary(projectA, 1), latestQuestion: question },
      [projectB]: { ...summary(projectB), lastRouterReplyAt: 5, lastRouterReply: "All done." },
    }),
    [
      { kind: "question", projectId: projectA, count: 1, question },
      { kind: "router-reply", projectId: projectB, text: "All done." },
    ],
  );
});

test("a focused page only interrupts for another project that is stuck on the user", () => {
  const question = { kind: "question", projectId: projectA, count: 1 } as const;
  const reply = { kind: "router-reply", projectId: projectA } as const;
  const here = { focused: true, activeId: projectA, notifications: true };
  const elsewhere = { ...here, activeId: projectB };
  assert.equal(attentionChannel(question, here), undefined);
  assert.equal(attentionChannel(question, elsewhere), "toast");
  assert.equal(attentionChannel(reply, elsewhere), undefined);
  assert.equal(attentionChannel(reply, { ...here, focused: false }), "notification");
  const quiet = { ...here, focused: false, notifications: false };
  assert.equal(attentionChannel(question, quiet), undefined);
  assert.equal(attentionChannel(question, { ...quiet, activeId: projectB }), "toast");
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

test("Settings lists every problem with the place that fixes it", () => {
  const attention = readinessAttention({
    ready: false,
    issues: [
      { code: "recovery_pending", area: "engine", message: "Recovering." },
      workerAuth,
      {
        area: "workspace",
        code: "workspace_missing",
        message: "Gone.",
        params: { path: "/code" },
        projectId: projectA,
      },
    ],
  });
  assert.deepEqual(
    attention?.problems.map(({ problem, ...place }) => [problem.text, place]),
    [
      [
        "{provider} needs an API key or sign-in before the {role} can use “{model}”.",
        { section: "providers", provider: "private" },
      ],
      ["Can’t find {path}.", { projectId: projectA }],
    ],
  );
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

test("Settings asks for a missing model only away from the page that offers it", () => {
  const attention = readinessAttention({
    ready: false,
    issues: [
      { area: "router_model", code: "model_unconfigured", message: "No Router model." },
      { area: "worker_model", code: "model_unavailable", message: "Gone." },
    ],
  });
  const shown = (tab: "general" | "models") =>
    problemsElsewhere(attention?.problems ?? [], tab).map(({ problem }) => problem.text);
  assert.equal(shown("general")[0], "Choose a default Router model.");
  assert.equal(shown("general").length, 2);
  assert.deepEqual(shown("models"), shown("general").slice(1));
  const settingUp = problemsElsewhere(attention?.problems ?? [], "providers", true);
  assert.deepEqual(
    settingUp.map(({ problem }) => problem.text),
    shown("models"),
  );
});

test("a Worker that follows an unset Router model is not a second problem", () => {
  const attention = readinessAttention({
    ready: false,
    issues: [
      { area: "router_model", code: "model_unconfigured", message: "No Router model." },
      { area: "worker_model", code: "model_unconfigured", message: "No Worker model." },
    ],
  });
  assert.equal(attention?.extra, 0);
  assert.equal(attention?.problems.length, 1);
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

test("other projects report pending questions and blocked tickets apart, never the current project", () => {
  const projects = [{ id: projectA }, { id: projectB }, { id: projectC }];
  const attention = (...summaries: ProjectActivitySummary[]) =>
    otherProjectsAttention(
      Object.fromEntries(summaries.map((item) => [item.projectId, item])),
      projects,
      projectA,
      { [projectB]: 10, [projectC]: 10 },
    );
  const question = "Pending question in another project";
  const blocked = "Blocked ticket in another project";
  assert.equal(attention(summary(projectA, 1, 0, 1), summary(projectB, 0, 3)), undefined);
  assert.deepEqual(attention(summary(projectB, 1)), { tone: "question", labels: [question] });
  assert.deepEqual(attention(summary(projectC, 0, 0, 2)), { tone: "blocked", labels: [blocked] });
  assert.deepEqual(attention(summary(projectB, 0, 0, 1), summary(projectC, 1)), {
    tone: "question",
    labels: [question, blocked],
  });
  const replied = { ...summary(projectC), lastRouterReplyAt: 11 };
  const reply = "New reply in another project";
  assert.deepEqual(attention(replied), { tone: "reply", labels: [reply] });
  assert.equal(attention({ ...replied, lastRouterReplyAt: 10 }), undefined);
  assert.deepEqual(attention(replied, summary(projectB, 1)), {
    tone: "question",
    labels: [question, reply],
  });
});

test("projects that need the user come first, then those with a new reply", () => {
  const projects = [{ id: projectA }, { id: projectB }, { id: projectC }, { id: projectD }];
  const activity = {
    [projectA]: summary(projectA, 0, 2),
    [projectB]: { ...summary(projectB), lastRouterReplyAt: 11 },
    [projectC]: summary(projectC),
    [projectD]: summary(projectD, 0, 0, 1),
  };
  assert.deepEqual(
    byAttention(projects, activity, { [projectB]: 10 }).map(({ id }) => id),
    [projectD, projectB, projectA, projectC],
  );
});
