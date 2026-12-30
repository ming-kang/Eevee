import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import {
  parseWithSchema,
  plainText,
  type RouterTurnsPage,
  type RouterTurnsQuery,
  RouterTurnsQuerySchema,
  TURN_PREVIEW_LENGTH,
} from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { userTextForPreview } from "./excerpt.ts";
import type { RouterHistoryEvent, RouterHistoryIndex } from "./records.ts";
import { excerpt } from "./text.ts";

function bodyLength({ text, bodyEnd, annotations }: RouterHistoryEvent) {
  const { body } = userTextForPreview(text.slice(0, bodyEnd), annotations, true);
  let length = 0;
  for (const _ of body) length++;
  return length;
}

function turnPreview({ text, annotations }: RouterHistoryEvent) {
  const { body, quote } = userTextForPreview(text, annotations);
  const sample = excerpt(body || quote || "", 0, TURN_PREVIEW_LENGTH * 2);
  const preview = plainText(sample) || sample;
  return preview.length <= TURN_PREVIEW_LENGTH
    ? preview
    : excerpt(preview, 0, TURN_PREVIEW_LENGTH - 1);
}

export function readTurns(index: RouterHistoryIndex, input: RouterTurnsQuery): RouterTurnsPage {
  const {
    turn,
    entryId,
    limit = 17,
  } = parseWithSchema(RouterTurnsQuerySchema, input, "RouterTurnsQuery");
  if (turn !== undefined && entryId !== undefined)
    throw new ProjectError("invalid_request", "Use only one of turn or entryId.");
  const window = index.turns({ turn, entryId, limit });
  return {
    conversationId: ROOT_CONVERSATION_ID,
    through: index.position().through,
    total: window?.total ?? 0,
    firstEntryId: window?.firstEntryId ?? null,
    focus: window?.focus ?? null,
    rows:
      window?.events.map((event, i) => ({
        turn: window.start + i,
        entryId: event.entryId,
        at: event.at,
        preview: turnPreview(event),
        bodyLength: bodyLength(event),
        ...(event.imageCount && { imageCount: event.imageCount }),
      })) ?? [],
  };
}
