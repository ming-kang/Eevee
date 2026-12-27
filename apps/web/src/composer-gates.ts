import type { CompactConversationRequest, ModelInfo } from "@eevee/protocol";
import { compactInvocation } from "./composer-slash.ts";
import { type Draft, hasDraft } from "./drafts.ts";
import type { ReadinessNotice } from "./readiness-core.ts";
import { matchesShortcut } from "./shortcuts.ts";
import { readStorage, writeStorage } from "./storage.ts";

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
  suggestion?: boolean;
}): "send" | "newline" | "followUp" | "pick" {
  if (input.suggestion && !input.shift && !input.mod && !input.alt) return "pick";
  if (input.alt && !input.shift && !input.mod && input.canFollowUp) return "followUp";
  const effective = input.coarsePointer ? "mod_enter" : input.pref;
  if (effective === "mod_enter") return input.mod ? "send" : "newline";
  return input.shift ? "newline" : "send";
}

type SendGate =
  | { kind: "empty" }
  | ({ kind: "blocked" } & ReadinessNotice)
  | { kind: "compact"; request: CompactConversationRequest }
  | { kind: "message" };

export function sendGate(
  draft: Draft,
  options: {
    readiness?: ReadinessNotice;
    model?: Pick<ModelInfo, "input">;
    attaching?: boolean;
  },
): SendGate {
  const { readiness, model, attaching } = options;
  if (attaching) return { kind: "blocked", summary: "Adding attachments…" };
  if (readiness) return { kind: "blocked", ...readiness };
  if (!hasDraft(draft)) return { kind: "empty" };
  const { text, attachments, annotations } = draft;
  const compact = compactInvocation(text);
  if (compact) {
    return attachments.length || annotations?.length
      ? { kind: "blocked", summary: "Remove attachments before compacting." }
      : { kind: "compact", request: compact };
  }
  if (
    model?.input &&
    !model.input.includes("image") &&
    attachments.some((item) => item.kind !== "paste" && item.mimeType?.startsWith("image/"))
  ) {
    return { kind: "blocked", summary: "This model cannot read images.", section: "models" };
  }
  return { kind: "message" };
}

export function isStopShortcut(event: KeyboardEvent) {
  return (
    !event.defaultPrevented &&
    !event.repeat &&
    !event.isComposing &&
    event.keyCode !== 229 &&
    matchesShortcut(event, "stop")
  );
}
