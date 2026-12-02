import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  deriveLiveActivity,
  poseForToolName,
} from "../src/components/transcript/activity-state.ts";
import {
  computeScrollIndicators,
  didConversationTargetChange,
  nextScrollTopForContentUpdate,
} from "../src/components/transcript/scroll-state.ts";
import {
  createDisclosureState,
  stepDisclosureOnLiveChange,
  stepDisclosureOnUserToggle,
} from "../src/components/transcript/useAutoExpandDisclosure.ts";
import { foldTurns, outlineEntries, workedWorkItems } from "../src/lib/transcript.ts";

describe("useAutoExpandDisclosure state machine", () => {
  it("opens while streaming and auto-collapses on completion when user never toggled", () => {
    let state = createDisclosureState(true);
    assert.equal(state.open, true);
    assert.equal(state.userInteracted, false);

    state = stepDisclosureOnLiveChange(state, false);
    assert.equal(state.open, false);
    assert.equal(state.wasLive, false);
  });

  it("respects manual collapse while streaming and stays closed on completion", () => {
    let state = createDisclosureState(true);
    state = stepDisclosureOnUserToggle(state, false);
    assert.equal(state.open, false);
    assert.equal(state.userInteracted, true);

    state = stepDisclosureOnLiveChange(state, false);
    assert.equal(state.open, false);
  });

  it("respects manual expand after completion and keeps it open", () => {
    let state = createDisclosureState(false);
    assert.equal(state.open, false);

    state = stepDisclosureOnUserToggle(state, true);
    assert.equal(state.open, true);

    state = stepDisclosureOnLiveChange(state, false);
    assert.equal(state.open, true);
  });

  it("opens immediately when forceOpen fires (e.g. error or revealed edit)", () => {
    let state = createDisclosureState(false);
    state = stepDisclosureOnLiveChange(state, false, true);
    assert.equal(state.open, true);
  });
});

describe("outlineEntries proportional weights and sections", () => {
  it("computes sm/md/lg weights and extracts heading sections for structured replies", () => {
    const entries = outlineEntries([
      { kind: "user", key: "u1", id: 1, text: "Short question" },
      { kind: "assistant", key: "a1", text: "Short answer" },
      { kind: "user", key: "u2", id: 2, text: "Design plan" },
      {
        kind: "assistant",
        key: "a2",
        text: `# Architecture\n\n${"details ".repeat(180)}\n\n## Storage\n\nMore details\n\n### Cache\n\nNotes`,
      },
    ]);

    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.weight, "sm");
    assert.equal(entries[0]?.sections, undefined);
    assert.equal(entries[1]?.weight, "lg");
    assert.equal(entries[1]?.sections?.length, 3);
    assert.deepEqual(
      entries[1]?.sections?.map((s) => ({ depth: s.depth, text: s.text })),
      [
        { depth: 1, text: "Architecture" },
        { depth: 2, text: "Storage" },
        { depth: 3, text: "Cache" },
      ],
    );
  });
});

describe("transcript streaming scroll state", () => {
  it("preserves upward scroll position across streaming growth unless activeRef changes", () => {
    assert.equal(didConversationTargetChange(undefined, "router"), true);
    assert.equal(didConversationTargetChange("router", "router"), false);
    assert.equal(didConversationTargetChange("router", "worker-abc"), true);

    const scrolledUp = computeScrollIndicators({
      scrollTop: 400,
      scrollHeight: 1600,
      clientHeight: 600,
    });
    assert.equal(scrolledUp.stick, false);
    assert.equal(scrolledUp.showScrollBottom, true);
    assert.equal(scrolledUp.fadeTop, true);
    assert.equal(scrolledUp.fadeBottom, true);

    assert.equal(
      nextScrollTopForContentUpdate(scrolledUp.stick, {
        scrollTop: 400,
        scrollHeight: 2200,
      }),
      400,
    );

    const nearBottom = computeScrollIndicators({
      scrollTop: 1550,
      scrollHeight: 2200,
      clientHeight: 600,
    });
    assert.equal(nearBottom.stick, true);
    assert.equal(nearBottom.showScrollBottom, false);
    assert.equal(
      nextScrollTopForContentUpdate(nearBottom.stick, {
        scrollTop: 1550,
        scrollHeight: 2500,
      }),
      2500,
    );
  });
});

describe("live worklog grouping and activity pose derivation", () => {
  it("groups live turn work items while keeping trailing streaming assistant reply outside", () => {
    const folded = foldTurns(
      [
        { kind: "user", key: "u1", id: 1, text: "Check logs", at: 1000 },
        { kind: "thinking", key: "t1", text: "planning", at: 1200 },
        { kind: "bash", key: "b1", command: "npm test", status: "err", output: "fail", at: 2000 },
        { kind: "assistant", key: "live:text", text: "Found an error", streaming: true },
      ],
      true,
    );

    assert.deepEqual(
      folded.map((i) => i.kind),
      ["user", "worked", "assistant"],
    );
    const worked = folded[1];
    assert.ok(worked && worked.kind === "worked");
    assert.equal(worked.live, true);
    assert.equal(worked.startedAt, 1000);
    assert.equal(worked.hasError, true);
    assert.deepEqual(
      workedWorkItems(worked).map((i) => i.kind),
      ["thinking", "bash"],
    );
  });

  it("maps live tool names and conversation state to ActivityDots poses", () => {
    assert.equal(poseForToolName("read"), "searching");
    assert.equal(poseForToolName("grep"), "searching");
    assert.equal(poseForToolName("edit"), "writing");
    assert.equal(poseForToolName("write"), "writing");
    assert.equal(poseForToolName("bash"), "running");

    const baseLive = {
      busy: true,
      turns: 1,
      partialText: "",
      partialThinking: "",
      partialToolCalls: [],
      activeTools: [],
      nestedTools: [],
      compacting: false,
    };

    assert.equal(deriveLiveActivity({ ...baseLive, compacting: true }).pose, "thinking");
    assert.equal(deriveLiveActivity({ ...baseLive, retryError: "503" }).pose, "waiting");
    assert.equal(deriveLiveActivity({ ...baseLive, partialText: "Hello" }).pose, "writing");
    assert.equal(
      deriveLiveActivity({
        ...baseLive,
        activeTools: [{ callId: "1", name: "grep", status: "running" }],
      }).pose,
      "searching",
    );
  });
});
