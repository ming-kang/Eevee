import type { ProjectId } from "@eevee/protocol";
import { type Draft, routerDraftKey } from "../drafts.ts";
import type { LocaleKey } from "../i18n-core.ts";
import { splitAnnotations } from "../quote.ts";
import { getDraftStore } from "../use-draft.ts";

export const MAX_FILL_CHARS = 4_000;

export type Fill = { readonly draft: Draft; readonly text: string };
export type Refusal = { readonly refused: LocaleKey };

// Bidi, zero-width, control and tag characters could make the draft say something the user can't see.
const HIDDEN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes.
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e01ef}]/gu;
const COMMAND = /^\/[a-zA-Z0-9][\w-]*(?:\s|$)|\/skill:/;
const UNFINISHED_COMMAND = /^[/／][^\s/]*(?:\s|$)/;

export const visibleText = (text: string) =>
  text
    .replace(/\r\n?/g, "\n")
    .replace(HIDDEN, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

function paragraphAt(text: string, part: string): number {
  for (let at = text.lastIndexOf(part); at >= 0; at = at ? text.lastIndexOf(part, at - 1) : -1) {
    const before = text.slice(0, at);
    const after = text.slice(at + part.length);
    if ((!before || before.endsWith("\n\n")) && (!after || after.startsWith("\n\n"))) return at;
  }
  return -1;
}

export function fillDraft(
  { draft, busy }: { readonly draft: Draft; readonly busy: boolean },
  raw: string,
  previous?: string,
): Fill | Refusal {
  const text = visibleText(raw);
  if (!text) return { refused: "This button has no text to add." };
  if (text.length > MAX_FILL_CHARS)
    return { refused: "This text is too long to add to the draft." };
  if (COMMAND.test(text) || splitAnnotations(text).annotations.length)
    return { refused: "This text would run a command, so it wasn’t added to the draft." };
  if (busy) return { refused: "Draft busy. Try again in a moment." };
  if (draft.paused) return { refused: "Finish editing the earlier message first." };
  if (UNFINISHED_COMMAND.test(draft.text.trim()))
    return { refused: "Send or clear the command in the draft first." };

  if (paragraphAt(draft.text, text) >= 0) return { draft, text };
  const old = previous ? paragraphAt(draft.text, previous) : -1;
  if (previous && old >= 0) {
    const next = draft.text.slice(0, old) + text + draft.text.slice(old + previous.length);
    return { draft: { ...draft, text: next }, text };
  }
  const kept = draft.text.trimEnd();
  return { draft: { ...draft, text: kept ? `${kept}\n\n${text}` : text }, text };
}

export function fillRouterDraft(
  projectId: ProjectId,
  text: string,
  previous?: string,
): Fill | Refusal {
  const store = getDraftStore(routerDraftKey(projectId));
  const fill = fillDraft(store.snapshot(), text, previous);
  if ("draft" in fill && fill.draft !== store.snapshot().draft) store.change(() => fill.draft);
  return fill;
}
