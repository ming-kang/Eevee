import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type McpServerConfigPayload,
  type McpStateResponse,
  REDACTED_SECRET,
  type SkillEntry,
} from "@eevee/protocol";
import {
  buildConfig,
  connection,
  connectionChanged,
  connectionTarget,
  splitCommand,
  validateName,
} from "./connection.ts";
import { importServers, parseServers, updateServerChoice } from "./import.ts";
import { labels } from "./labels.ts";
import { McpStore } from "./mcp-state.ts";
import {
  globalPolicy,
  matchingSkills,
  serverNames,
  withEnabled,
  withExposure,
  withRole,
  withToolExposure,
} from "./policies.ts";

const t = labels.en;
const skill: SkillEntry = {
  name: "extract",
  path: "/tools/docs/SKILL.md",
  baseDir: "/tools/docs",
  source: "global",
  description: "Read documents",
  defaultMode: "model",
  effectiveMode: "user",
  disableModelInvocation: false,
};
const state: McpStateResponse = { servers: { existing: { command: "helper" } }, status: [] };
const updated: McpStateResponse = {
  servers: { remote: { url: "https://example.test" } },
  status: [],
};

test("skill search matches visible names and descriptions only; restoring defaults keeps other global policies", () => {
  const current = {
    skills: [skill],
    diagnostics: [],
    globalPolicy: { extract: "user", archive: "disabled" },
    projectPolicy: { elsewhere: "model" },
  } as const;
  const latest = { ...current, skills: [skill], diagnostics: [] };
  assert.equal(matchingSkills([skill], "extract READ").length, 1);
  assert.deepEqual(matchingSkills([skill], "DOCS"), []);
  assert.deepEqual(matchingSkills([skill], "extract other"), []);
  assert.deepEqual(globalPolicy(latest, skill, "model"), { archive: "disabled" });
  assert.deepEqual(globalPolicy(latest, skill, "disabled"), {
    extract: "disabled",
    archive: "disabled",
  });
  assert.equal(globalPolicy(latest, { ...skill, path: "/other" }, "model"), undefined);
  assert.equal(globalPolicy(latest, { ...skill, effectiveMode: "disabled" }, "model"), undefined);
});

test("command editing round-trips Windows paths, quotes, empty arguments and advanced server settings", () => {
  const original: McpServerConfigPayload = {
    type: "stdio",
    command: "C:\\Program Files\\bin\\runner.exe",
    args: ["--folder", "C:\\User data", "", `a 'b' and "c"`],
    cwd: "D:\\tools",
    env: { TEST: REDACTED_SECRET },
    exposure: "deferred",
    enabled: false,
    timeout: 15,
    protocol: "auto",
  };
  const draft = connection("run", original);
  assert.deepEqual(buildConfig(draft, "en", original), original);
  assert.deepEqual(splitCommand('runner --root="path here"', t), ["runner", "--root=path here"]);
  assert.throws(() => splitCommand('runner "oops', t), /Unclosed/);
  assert.throws(
    () =>
      buildConfig(
        { ...draft, env: [{ id: 1, name: "OTHER", value: REDACTED_SECRET }] },
        "en",
        original,
      ),
    /redaction/,
  );
});

test("an HTTP edit retains redacted headers and OAuth, adopts fresh grants, and rejects credential loss and duplicates", () => {
  const original: McpServerConfigPayload = {
    type: "streamable-http",
    url: "https://example.test/mcp",
    headers: { Authorization: REDACTED_SECRET },
    oauth: { clientSecret: REDACTED_SECRET, clientId: "client", clientRegistration: "dcr" },
    toolExposure: { "*_read": "deferred" },
  };
  const draft = connection("docs", original);
  const latest = { ...original, roles: { router: false } };
  assert.equal(connectionChanged(draft, latest), false);
  assert.equal(connectionChanged(draft, { ...latest, url: "https://other.example" }), true);
  assert.ok(connectionChanged(draft, undefined));
  assert.deepEqual(buildConfig(draft, "en", latest), latest);
  assert.throws(
    () =>
      buildConfig(
        { ...draft, headers: [{ id: 1, name: "New", value: REDACTED_SECRET }] },
        "en",
        latest,
      ),
    /redaction/,
  );
  assert.throws(
    () =>
      buildConfig(
        { ...draft, headers: [...draft.headers, { id: 1, name: "authorization", value: "" }] },
        "en",
        latest,
      ),
    /Duplicate/,
  );
  assert.throws(() => buildConfig({ ...draft, url: "file:///tmp" }, "en", latest), /HTTPS/);
  const changed = buildConfig({ ...draft, transport: "stdio", command: "runner" }, "en", latest);
  assert.deepEqual(changed, {
    type: "stdio",
    command: "runner",
    roles: latest.roles,
    toolExposure: latest.toolExposure,
  });
});

test("the structured form can save without starting and mixed JSON keeps disabled servers off", () => {
  const local = { ...connection("local"), transport: "stdio" as const, command: "runner" };
  assert.deepEqual(buildConfig({ ...local, start: false }, "en"), {
    type: "stdio",
    command: "runner",
    enabled: false,
  });
  assert.deepEqual(buildConfig(local, "en"), { type: "stdio", command: "runner" });
  const servers = parseServers(
    JSON.stringify({
      enabled: { command: "one" },
      disabled: { command: "two", disabled: true, enabled: true },
      offline: { command: "three", enabled: false },
    }),
    [],
    t,
  );
  assert.deepEqual(
    servers.map(([, entry]) => entry.enabled !== false),
    [true, false, false],
  );
});

test("review shows the command with argument boundaries, but not environment or HTTP credentials", () => {
  assert.equal(
    connectionTarget({ command: "run", args: ["a b", "--preview"], env: { KEY: "secret" } }),
    'run "a b" --preview',
  );
  assert.equal(
    connectionTarget({
      url: "https://name:pass@example.test/mcp?key=secret#token",
      headers: { Authorization: "secret" },
    }),
    "https://example.test/mcp?…",
  );
});

test("back from JSON review keeps per-server decisions without dropping other input fields", () => {
  const text = JSON.stringify({
    servers: { docs: { command: "one", disabled: true, extra: "keep" }, local: { command: "two" } },
  });
  const updated = updateServerChoice(updateServerChoice(text, "docs", true, t), "local", false, t);
  assert.deepEqual(JSON.parse(updated).servers.docs, {
    command: "one",
    enabled: true,
    extra: "keep",
  });
  assert.deepEqual(
    parseServers(updated, [], t).map(([, entry]) => entry.enabled),
    [true, false],
  );
});

test("reviewed entries are saved with explicit per-server choices, including initially disabled servers", async () => {
  const entries = parseServers(
    '{"local":{"command":"one"},"remote":{"url":"https://example.test","disabled":true}}',
    [],
    t,
  );
  const saved = new Map<string, McpServerConfigPayload>();
  await importServers(
    entries.map(([name, config]) => [name, withEnabled(config, name === "remote")]),
    state,
    async (name, config) => {
      saved.set(name, config);
      return state;
    },
    t,
  );
  assert.deepEqual(saved.get("local"), { command: "one", enabled: false });
  assert.deepEqual(saved.get("remote"), { url: "https://example.test" });
});

test("global tools and role defaults are removed without losing matching wildcard exceptions", () => {
  const base = { command: "runner" };
  assert.deepEqual(withRole(withRole(base, "router", false), "router", true), base);
  assert.deepEqual(withRole(withRole(base, "worker", false), "router", true), {
    ...base,
    roles: { worker: false },
  });
  assert.deepEqual(withEnabled(withEnabled(base, false), true), base);
  assert.deepEqual(withExposure(withExposure(base, "hidden"), "direct"), base);
  assert.deepEqual(
    withToolExposure(withToolExposure(base, "read", "hidden"), "read", "direct"),
    base,
  );
  const pattern = { ...base, toolExposure: { "*": "hidden" as const } };
  assert.deepEqual(withToolExposure(pattern, "read", "direct"), {
    ...base,
    toolExposure: { "*": "hidden", read: "direct" },
  });
});

test("JSON supports common maps, preserves native options, and never accepts an override as a global server", () => {
  const config = {
    serverUrl: "https://example.test",
    disabled: true,
    protocol: "auto",
    oauth: { clientId: "id" },
    autoApprove: true,
  };
  const servers = { docs: config };
  for (const input of [servers, { mcpServers: servers }, { servers }]) {
    assert.deepEqual(parseServers(JSON.stringify(input), [], t), [
      ["docs", { url: config.serverUrl, enabled: false, protocol: "auto", oauth: config.oauth }],
    ]);
  }
  assert.throws(() => parseServers('{"docs":{"enabled":false}}', [], t), /docs/);
  assert.throws(
    () =>
      parseServers(
        '{"docs":{"url":"https://example.test","oauth":{"clientSecret":"[REDACTED]"}}}',
        [],
        t,
      ),
    /redaction/,
  );
  assert.throws(() => validateName("bad name", [], t), /letters/);
  assert.throws(() => validateName("existing", serverNames(state), t), /already/);
});

test("imports validate the whole batch first; partial failures retain only uncommitted servers and the API reason", async () => {
  const saved: string[] = [];
  const save = async (name: string) => {
    if (name === "second") throw { message: "Failed", detail: "Transport mismatch" };
    saved.push(name);
    return state;
  };
  const entries = {
    first: { command: "one" },
    second: { command: "two" },
    third: { command: "three" },
  };
  assert.throws(() => parseServers(JSON.stringify({ ...entries, invalid: {} }), [], t));
  await assert.rejects(
    importServers(
      parseServers(JSON.stringify({ ...entries, existing: { command: "run" } }), [], t),
      state,
      save,
      t,
    ),
  );
  assert.deepEqual(saved, []);
  const result = await importServers(parseServers(JSON.stringify(entries), [], t), state, save, t);
  assert.ok(result);
  assert.deepEqual(saved, ["first"]);
  assert.match(result.error.message, /Transport mismatch/);
  assert.deepEqual(JSON.parse(result.text), {
    mcpServers: { second: entries.second, third: entries.third },
  });
});

test("the active MCP panel shares one live subscription and ignores a late GET after a frame", async () => {
  const delayed = Promise.withResolvers<McpStateResponse>();
  const pushed = Promise.withResolvers<void>();
  let streams = 0;
  let signal: AbortSignal | undefined;
  const store = new McpStore({
    getState: () => delayed.promise,
    async *streamState(options) {
      streams++;
      signal = options?.signal;
      yield updated;
      pushed.resolve();
      await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
    },
  });
  const first = store.subscribe(() => {});
  const second = store.subscribe(() => {});
  await pushed.promise;
  delayed.resolve(state);
  await delayed.promise;
  assert.deepEqual(store.getSnapshot().data, updated);
  assert.equal(streams, 1);
  first();
  assert.equal(signal?.aborted, false);
  second();
  assert.equal(signal?.aborted, true);
});

test("leaving the MCP page during preflight prevents a late write and concurrent operations cannot race", async () => {
  const pending = Promise.withResolvers<McpStateResponse>();
  const store = new McpStore({
    getState: () => pending.promise,
    async *streamState() {
      yield await pending.promise;
    },
  });
  const leave = store.subscribe(() => {});
  let writes = 0;
  const save = async () => writes++;
  const first = store.change(save, "busy");
  await assert.rejects(store.change(save, "busy"), /busy/);
  leave();
  pending.resolve(state);
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(writes, 0);
});
