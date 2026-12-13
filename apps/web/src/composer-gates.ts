import type { LocaleKey } from "./i18n-core.ts";
import { readStorage, writeStorage } from "./storage.ts";

export const TOO_LONG_CHARS = 30_000;

export type SendShortcut = "enter" | "mod_enter";
const SEND_SHORTCUT_KEY = "eevee:send-shortcut";

export function readSendShortcut(storage?: Pick<Storage, "getItem">): SendShortcut {
  return readStorage(SEND_SHORTCUT_KEY, storage) === "mod_enter" ? "mod_enter" : "enter";
}

export function writeSendShortcut(value: SendShortcut, storage?: Pick<Storage, "setItem">) {
  writeStorage(SEND_SHORTCUT_KEY, value, storage);
}

export function resolveEnterAction(input: {
  shift: boolean;
  mod: boolean;
  pref: SendShortcut;
  coarsePointer: boolean;
  alt?: boolean;
  canFollowUp?: boolean;
}): "send" | "newline" | "followUp" {
  if (input.alt && !input.shift && !input.mod && input.canFollowUp) return "followUp";
  const effective = input.coarsePointer ? "mod_enter" : input.pref;
  if (effective === "mod_enter") return input.mod ? "send" : "newline";
  return input.shift ? "newline" : "send";
}

export type SendMoment = {
  readonly hasDraft: boolean;
  readonly hasImageAttachment: boolean;
  readonly submitting: boolean;
  readonly attaching: boolean;
  readonly blockReason?: LocaleKey;
  readonly compactWithAttachments: boolean;
  readonly textTooLong: boolean;
  readonly attachmentsFull: boolean;
  readonly modelSupportsImages: boolean;
};

type SendGate = {
  readonly code: string;
  readonly tip: LocaleKey;
};

type SendGateResult = {
  readonly gate?: SendGate;
  readonly sendDisabled: boolean;
  readonly editable: boolean;
};

export function sendGate(moment: SendMoment): SendGateResult {
  const active: SendGate[] = [];
  if (moment.blockReason) active.push({ code: "blocked", tip: moment.blockReason });
  if (moment.compactWithAttachments)
    active.push({
      code: "compact_with_attachments",
      tip: "Remove attachments before compacting.",
    });
  if (moment.hasImageAttachment && !moment.modelSupportsImages)
    active.push({ code: "model_does_not_support_images", tip: "This model cannot read images." });
  if (moment.textTooLong && moment.attachmentsFull)
    active.push({
      code: "too_long_full",
      tip: "Message is too long. Remove an attachment to attach it as a file.",
    });
  if (moment.attaching) active.push({ code: "attaching", tip: "Adding attachments…" });
  const first = active[0];
  return {
    ...(first ? { gate: first } : {}),
    sendDisabled: !moment.hasDraft || first !== undefined,
    editable: !moment.submitting,
  };
}

export function isStopShortcut(event: KeyboardEvent) {
  return (
    !event.defaultPrevented &&
    !event.repeat &&
    !event.isComposing &&
    event.keyCode !== 229 &&
    (event.metaKey || event.ctrlKey) &&
    event.shiftKey &&
    event.key === "Backspace"
  );
}
