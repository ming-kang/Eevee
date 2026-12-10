import type { LocaleKey } from "./i18n-core.ts";
import { readStorage, writeStorage } from "./storage.ts";

export const TOO_LONG_CHARS = 30_000;

export type SendShortcut = "enter" | "mod_enter";
export const SEND_SHORTCUT_KEY = "eevee:send-shortcut";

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
}): "send" | "newline" {
  const effective = input.coarsePointer ? "mod_enter" : input.pref;
  if (effective === "mod_enter") return input.mod ? "send" : "newline";
  return input.shift ? "newline" : "send";
}

export type SendMoment = {
  readonly hasDraft: boolean;
  readonly hasAttachments: boolean;
  readonly hasImageAttachment: boolean;
  readonly submitting: boolean;
  readonly attaching: boolean;
  readonly blocksRouter: boolean;
  readonly blockReason?: LocaleKey;
  readonly compactWithAttachments: boolean;
  readonly textTooLong: boolean;
  readonly attachmentsFull: boolean;
  readonly modelSupportsImages: boolean;
};

export type SendGate = {
  readonly code: string;
  readonly tip: LocaleKey;
  readonly severity: "hint" | "draft" | "hard";
};

export type SendGateResult = {
  readonly gate?: SendGate;
  readonly sendDisabled: boolean;
  readonly editable: boolean;
};

const severityRank = { hint: 0, draft: 1, hard: 2 } as const;

export function sendGate(moment: SendMoment): SendGateResult {
  const active: SendGate[] = [];
  if (moment.blocksRouter && moment.blockReason)
    active.push({ code: "blocked", tip: moment.blockReason, severity: "hard" });
  if (moment.compactWithAttachments)
    active.push({
      code: "compact_with_attachments",
      tip: "Remove attachments before compacting.",
      severity: "draft",
    });
  if (moment.hasImageAttachment && !moment.modelSupportsImages)
    active.push({
      code: "model_does_not_support_images",
      tip: "This model cannot read images.",
      severity: "draft",
    });
  if (moment.textTooLong && moment.attachmentsFull)
    active.push({
      code: "too_long_full",
      tip: "Message is too long. Remove an attachment to attach it as a file.",
      severity: "draft",
    });
  else if (moment.textTooLong)
    active.push({
      code: "too_long",
      tip: "Very long messages are sent as a file attachment.",
      severity: "hint",
    });
  if (moment.attaching)
    active.push({ code: "attaching", tip: "Adding attachments…", severity: "draft" });
  if (moment.submitting) active.push({ code: "submitting", tip: "Sending…", severity: "hint" });
  if (!moment.hasDraft) active.push({ code: "empty", tip: "Message is empty", severity: "draft" });
  const first = active[0];
  const severity = active.reduce(
    (max, gate) => (severityRank[gate.severity] > severityRank[max] ? gate.severity : max),
    "hint" as SendGate["severity"],
  );
  return {
    ...(first ? { gate: { ...first, severity } } : {}),
    sendDisabled: severity !== "hint" && active.length > 0,
    editable: !moment.submitting,
  };
}
