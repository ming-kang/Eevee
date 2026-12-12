import assert from "node:assert/strict";
import { test } from "node:test";
import {
  readSendShortcut,
  resolveEnterAction,
  type SendMoment,
  sendGate,
  writeSendShortcut,
} from "./composer-gates.ts";

const moment = (patch: Partial<SendMoment> = {}): SendMoment => ({
  hasDraft: true,
  hasImageAttachment: false,
  submitting: false,
  attaching: false,
  blocksRouter: false,
  compactWithAttachments: false,
  textTooLong: false,
  attachmentsFull: false,
  modelSupportsImages: true,
  ...patch,
});

test("empty drafts disable sending silently without a tip", () => {
  const result = sendGate(moment({ hasDraft: false }));
  assert.equal(result.gate, undefined);
  assert.equal(result.sendDisabled, true);
});

test("an empty draft does not mask a real reason", () => {
  const blocked = sendGate(
    moment({ hasDraft: false, blocksRouter: true, blockReason: "Choose a default Router model." }),
  );
  assert.equal(blocked.gate?.code, "blocked");
  assert.equal(blocked.sendDisabled, true);
});

test("the first active rule provides the tip", () => {
  const result = sendGate(
    moment({
      compactWithAttachments: true,
      blocksRouter: true,
      blockReason: "Choose a default Router model.",
    }),
  );
  assert.equal(result.gate?.code, "blocked");
  assert.equal(result.gate?.tip, "Choose a default Router model.");
  assert.equal(result.sendDisabled, true);
});

test("long drafts and in-flight sends neither block nor explain themselves", () => {
  const submitting = sendGate(moment({ submitting: true }));
  assert.equal(submitting.gate, undefined);
  assert.equal(submitting.sendDisabled, false);
  assert.equal(submitting.editable, false);
  const tooLong = sendGate(moment({ textTooLong: true }));
  assert.equal(tooLong.gate, undefined);
  assert.equal(tooLong.sendDisabled, false);
});

test("draft-stopping gates cover images, compaction, attaching, and full too-long", () => {
  assert.equal(
    sendGate(moment({ hasImageAttachment: true, modelSupportsImages: false })).gate?.code,
    "model_does_not_support_images",
  );
  assert.equal(
    sendGate(moment({ compactWithAttachments: true })).gate?.code,
    "compact_with_attachments",
  );
  assert.equal(sendGate(moment({ attaching: true })).gate?.code, "attaching");
  const full = sendGate(moment({ textTooLong: true, attachmentsFull: true }));
  assert.equal(full.gate?.code, "too_long_full");
  assert.equal(full.sendDisabled, true);
  assert.equal(sendGate(moment()).gate, undefined);
  assert.equal(sendGate(moment()).sendDisabled, false);
});

test("enter action matrix follows the preference and touch forcing", () => {
  const enter = (shift: boolean, mod: boolean, coarse = false) =>
    resolveEnterAction({ shift, mod, pref: "enter", coarsePointer: coarse });
  assert.equal(enter(false, false), "send");
  assert.equal(enter(true, false), "newline");
  assert.equal(enter(false, true), "send");
  const modEnter = (shift: boolean, mod: boolean, coarse = false) =>
    resolveEnterAction({ shift, mod, pref: "mod_enter", coarsePointer: coarse });
  assert.equal(modEnter(false, false), "newline");
  assert.equal(modEnter(false, true), "send");
  assert.equal(modEnter(true, true), "send");
  assert.equal(enter(false, false, true), "newline");
  assert.equal(enter(false, true, true), "send");
});

test("send shortcut preference defaults to enter and persists", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  assert.equal(readSendShortcut(storage), "enter");
  writeSendShortcut("mod_enter", storage);
  assert.equal(readSendShortcut(storage), "mod_enter");
  writeSendShortcut("enter", storage);
  assert.equal(readSendShortcut(storage), "enter");
});
