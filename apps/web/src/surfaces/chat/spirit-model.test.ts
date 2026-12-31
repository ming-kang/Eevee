import assert from "node:assert/strict";
import test from "node:test";
import { spiritCopy, spiritLabel, spiritStatusOf, spiritToneOf } from "./spirit-model.ts";

const runningLive = {
  run: { taskId: 7, startedAt: 1 },
};

test("spirit status mirrors connection and real live signals without fabricating progress", () => {
  assert.equal(spiritStatusOf(undefined, "open"), undefined);
  assert.equal(spiritStatusOf(runningLive as never, "open"), "replying");
  assert.equal(spiritStatusOf({ generation: { attempt: 1 } } as never, "open"), undefined);
  assert.equal(
    spiritStatusOf(
      { ...runningLive, compactions: [{ blocking: false, trigger: "auto" }] } as never,
      "open",
    ),
    "replying",
  );
  assert.equal(
    spiritStatusOf({ ...runningLive, generation: { retry: { attempt: 1 } } } as never, "open"),
    "retrying",
  );
  assert.equal(
    spiritStatusOf(
      {
        generation: { retry: { attempt: 1 } },
        compactions: [{ blocking: true, trigger: "manual" }],
      } as never,
      "open",
    ),
    "compacting",
  );
  assert.equal(
    spiritStatusOf({ ...runningLive, generation: { retry: { attempt: 1 } } } as never, "closed"),
    "offline",
  );
  assert.equal(spiritStatusOf(runningLive as never, "error"), "offline");
  assert.equal(spiritStatusOf(runningLive as never, "connecting"), "connecting");
});

test("active tools distinguish delegation/collaboration, file reading and execution from generic reply", () => {
  const slots = (names: string[], status = "running") => ({
    ...runningLive,
    tools: names.map((name, i) => ({ callId: `c${i}`, name, status })),
  });
  assert.equal(spiritStatusOf(slots(["read"]) as never, "open"), "reading");
  assert.equal(spiritStatusOf(slots(["open"]) as never, "open"), "working");
  assert.equal(
    spiritStatusOf(
      {
        ...runningLive,
        tools: [
          {
            callId: "p1",
            name: "open",
            status: "running",
            arguments: { ref: "eevee:work/a.md", as: "path" },
          },
        ],
      } as never,
      "open",
    ),
    "working",
  );
  assert.equal(
    spiritStatusOf(
      {
        ...runningLive,
        tools: [
          {
            callId: "p3",
            name: "open",
            status: "running",
            arguments: { ref: "eevee:work/a.md", as: "content" },
          },
        ],
      } as never,
      "open",
    ),
    "reading",
  );
  assert.equal(
    spiritStatusOf(
      {
        ...runningLive,
        nestedTools: [
          {
            callId: "cm/1",
            parentCallId: "cm",
            name: "open",
            status: "running",
            arguments: { ref: "eevee:work/a.md", as: "path" },
          },
        ],
      } as never,
      "open",
    ),
    "working",
  );
  assert.equal(spiritStatusOf(slots(["grep", "find"]) as never, "open"), "reading");
  assert.equal(spiritStatusOf(slots(["worker"]) as never, "open"), "collaborating");
  assert.equal(spiritStatusOf(slots(["read", "worker"]) as never, "open"), "collaborating");
  assert.equal(spiritStatusOf(slots(["bash", "read"]) as never, "open"), "reading");
  assert.equal(spiritStatusOf(slots(["bash", "edit"]) as never, "open"), "working");
  assert.equal(spiritStatusOf(slots(["unknown_custom_tool"]) as never, "open"), "working");
  assert.equal(spiritStatusOf(slots(["read"], "done") as never, "open"), "replying");

  const codemode = {
    ...runningLive,
    tools: [{ callId: "cm", name: "codemode", status: "running" }],
    nestedTools: [
      {
        callId: "cm/1",
        parentCallId: "cm",
        name: "read",
        status: "running",
        arguments: { path: "secret-file-name.ts" },
      },
    ],
  };
  assert.equal(spiritStatusOf(codemode as never, "open"), "reading");

  for (const locale of ["zh-CN", "en"] as const) {
    assert.equal(typeof spiritLabel("reading", locale), "string");
    assert.ok(spiritLabel("reading", locale).length > 0);
  }
  const readingZh = spiritLabel("reading", "zh-CN");
  assert.ok(!readingZh.includes("secret") && !readingZh.includes("secret-file-name.ts"));
  assert.equal(spiritLabel("collaborating", "zh-CN"), "正在与 Worker 协作");
  assert.ok(spiritLabel("collaborating", "en").length <= 24);
});

test("every spirit status has localized short copy and danger tone reserved for offline/retry", () => {
  const kinds = [
    "connecting",
    "offline",
    "compacting",
    "retrying",
    "collaborating",
    "reading",
    "working",
    "replying",
  ] as const;
  for (const locale of ["zh-CN", "en"] as const) {
    for (const kind of kinds) {
      const text = spiritLabel(kind, locale);
      assert.equal(text, spiritCopy[kind][locale]);
      assert.ok(text.length > 0 && text.length <= 24);
    }
  }
  assert.equal(spiritToneOf("offline"), "danger");
  assert.equal(spiritToneOf("retrying"), "danger");
  for (const kind of [
    "connecting",
    "compacting",
    "collaborating",
    "reading",
    "working",
    "replying",
  ] as const) {
    assert.equal(spiritToneOf(kind), "muted");
  }
});
