import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectSummary } from "@eevee/protocol";
import { readinessAttention } from "./readiness-core.ts";

const projects = [{ id: "alpha" }] as ProjectSummary[];

test("ignores a ready report and transient engine recovery", () => {
  assert.equal(readinessAttention(undefined, projects), undefined);
  assert.equal(readinessAttention({ ready: true, issues: [] }, projects), undefined);
  assert.equal(
    readinessAttention(
      {
        ready: false,
        issues: [{ code: "recovery_pending", area: "engine", message: "Recovering." }],
      },
      projects,
    ),
    undefined,
  );
});

test("points an unconfigured Router model at Models and blocks sending", () => {
  const attention = readinessAttention(
    {
      ready: false,
      issues: [
        { code: "recovery_pending", area: "engine", message: "Recovering." },
        { code: "router_model_unconfigured", area: "router_model", message: "No Router model." },
        { code: "worker_model_unconfigured", area: "worker_model", message: "No Worker model." },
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

test("points unconfigured Worker and Dreamer models at Models without blocking sending", () => {
  for (const [code, area] of [
    ["worker_model_unconfigured", "worker_model"],
    ["dreamer_model_unconfigured", "engine"],
  ] as const) {
    const attention = readinessAttention(
      { ready: false, issues: [{ code, area, message: "Model not configured." }] },
      projects,
    );
    assert.equal(attention?.blocksRouter, false);
    assert.deepEqual(attention?.target, { kind: "settings", section: "models" });
  }
});

test("points missing provider configuration and authentication at Providers", () => {
  for (const [code, area] of [
    ["router_provider_missing", "router_model"],
    ["provider_unauthenticated", "auth"],
  ] as const) {
    const attention = readinessAttention(
      { ready: false, issues: [{ code, area, message: "Provider not configured." }] },
      projects,
    );
    assert.deepEqual(attention?.target, { kind: "settings", section: "providers" });
  }
});

test("points a workspace issue at the affected project without blocking the Router", () => {
  const attention = readinessAttention(
    {
      ready: false,
      issues: [{ code: "workspace_missing", area: "workspace", message: 'Project "alpha": gone' }],
    },
    projects,
  );
  assert.equal(attention?.blocksRouter, false);
  assert.deepEqual(attention?.target, { kind: "project", projectId: "alpha" });
});
