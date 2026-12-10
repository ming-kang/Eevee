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
  hasAttachments: false,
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

test("empty drafts block with an explanation instead of a silent disabled button", () => {
  const result = sendGate(moment({ hasDraft: false }));
  assert.equal(result.gate?.code, "empty");
  assert.equal(result.gate?.tip, "Message is empty");
  assert.equal(result.sendDisabled, true);
});

test("the first active rule provides the tip while severity takes the strongest", () => {
  const result = sendGate(
    moment({
      blocksRouter: true,
      blockReason: "Choose a default Router model.",
      compactWithAttachments: true,
    }),
  );
  assert.equal(result.gate?.code, "blocked");
  assert.equal(result.gate?.severity, "hard");
  assert.equal(result.sendDisabled, true);
});

test("hint-only gates never disable sending", () => {
  const submitting = sendGate(moment({ submitting: true }));
  assert.equal(submitting.gate?.code, "submitting");
  assert.equal(submitting.sendDisabled, false);
  assert.equal(submitting.editable, false);
  const tooLong = sendGate(moment({ textTooLong: true }));
  assert.equal(tooLong.gate?.code, "too_long");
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
