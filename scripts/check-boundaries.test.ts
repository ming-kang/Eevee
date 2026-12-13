import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { checkSource, checkWorkspaceManifest, extractGitInvocations } from "./check-boundaries.ts";

const dir = (group: string, name: string) => join("/repo", group, name);
const dirs = {
  core: dir("packages", "core"),
  protocol: dir("packages", "protocol"),
  agent: dir("packages", "agent"),
  memory: dir("packages", "memory"),
  engine: dir("packages", "engine"),
  web: dir("apps", "web"),
};
const wsOf = (key: string) =>
  ({
    core: "@eevee/core",
    protocol: "@eevee/protocol",
    agent: "@eevee/agent",
    memory: "@eevee/memory",
    engine: "@eevee/engine",
    web: "@eevee/web",
  })[key] ?? "";

type SourceCase = readonly [
  relFile: string,
  deps: readonly string[],
  source: string,
  expect: RegExp | null,
];

const gitSource = 'import { execFile } from "node:child_process"; execFile("git", ["status"]);';
const clientImport = 'import { EeveeClient } from "@eevee/protocol/client";';
const sqliteImport = 'import { DatabaseSync } from "node:sqlite";';
const transport = /must not import HTTP client transport/;
const storage = /storage\/transport-agnostic/;

const sourceCases: Record<string, SourceCase[]> = {
  core: [
    [
      "src/index.ts",
      ["@eevee/protocol", "@eevee/agent", "@eevee/memory"],
      'import { AGENT_EXTENSIONS } from "@eevee/agent";\nimport { TicketRecordSchema } from "@eevee/protocol";',
      null,
    ],
    ["src/index.ts", ["@eevee/protocol"], clientImport, transport],
    ["src/index.ts", ["@eevee/agent", "@eevee/memory"], sqliteImport, storage],
  ],
  protocol: [["src/index.ts", [], 'import { readFileSync } from "node:fs";', /runtime-neutral/]],
  agent: [
    [
      "src/index.ts",
      ["@eevee/protocol"],
      'import { THINKING_LEVELS } from "@eevee/protocol";',
      null,
    ],
    ["src/index.ts", ["@eevee/protocol"], clientImport, transport],
    [
      "src/extensions/tasks/index.ts",
      [],
      'import { x } from "../mcp/index.ts";',
      /must not import sibling extension/,
    ],
    ["src/index.ts", [], 'import { x } from "./models/index.js";', /relative \.js import/],
  ],
  memory: [
    [
      "src/index.ts",
      ["@eevee/protocol"],
      'import { MEMORY_SOURCES } from "@eevee/protocol";',
      null,
    ],
    ["src/index.ts", ["@eevee/protocol"], clientImport, transport],
    ["src/index.ts", ["@eevee/protocol"], sqliteImport, storage],
  ],
  engine: [
    [
      "src/index.ts",
      [],
      'import { Host } from "@earendil-works/chord";',
      /root host runtime is forbidden/,
    ],
    ["src/workspace-git.ts", [], gitSource, null],
    ["src/workspace-files.ts", [], gitSource, /production source must not invoke git/],
  ],
  web: [
    ["src/App.tsx", ["@eevee/protocol"], clientImport, null],
    [
      "src/App.tsx",
      ["@eevee/protocol"],
      'import { readFile } from "node:fs/promises";',
      /browser-only/,
    ],
  ],
};

test("workspace manifest DAG enforces unidirectional boundaries", () => {
  const allowed: readonly (readonly [string, readonly string[]])[] = [
    ["@eevee/agent", ["@eevee/protocol"]],
    ["@eevee/memory", ["@eevee/protocol"]],
    ["@eevee/core", ["@eevee/protocol", "@eevee/agent", "@eevee/memory"]],
  ];
  for (const [workspaceName, deps] of allowed) {
    const dependencies = Object.fromEntries(deps.map((dep) => [dep, "0.0.1"]));
    assert.deepEqual(checkWorkspaceManifest({ workspaceName, dependencies }), [], workspaceName);
  }
  const forbidden: readonly (readonly [string, string])[] = [
    ["@eevee/core", "@eevee/engine"],
    ["@eevee/agent", "@eevee/memory"],
    ["@eevee/protocol", "@eevee/agent"],
    ["@eevee/web", "@eevee/engine"],
  ];
  for (const [workspaceName, dep] of forbidden) {
    const violations = checkWorkspaceManifest({
      workspaceName,
      dependencies: { [dep]: "0.0.1" },
    });
    assert.match(violations[0] ?? "", new RegExp(`forbidden workspace dependency -> ${dep}`));
  }
});

test("source boundary checker catches layer, runtime, extension, and relative import violations", () => {
  for (const [key, cases] of Object.entries(sourceCases)) {
    const workspaceDir = dirs[key as keyof typeof dirs];
    for (const [relFile, deps, sourceText, expect] of cases) {
      const violations = checkSource({
        workspaceName: wsOf(key),
        workspaceDir,
        file: join(workspaceDir, relFile),
        sourceText,
        declaredDeps: new Set(deps),
      });
      if (expect === null) assert.deepEqual(violations, [], `${key}/${relFile}`);
      else assert.match(violations[0] ?? "", expect, `${key}/${relFile}`);
    }
  }
});

test("git invocation detection covers direct, aliased, and namespace child_process calls", () => {
  for (const source of [
    'import { spawn as launch } from "node:child_process"; launch("git", []);',
    'import * as cp from "node:child_process"; cp.exec("git status");',
    'import { execFileSync } from "child_process"; execFileSync("git.exe", []);',
  ]) {
    assert.equal(extractGitInvocations(source).length, 1, source);
  }
  assert.deepEqual(
    extractGitInvocations('import { spawn } from "node:child_process"; spawn("node", []);'),
    [],
  );
});
