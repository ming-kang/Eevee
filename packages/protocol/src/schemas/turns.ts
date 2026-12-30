import { arr, int, nullable, num, obj, opt, type Static, str } from "@earendil-works/pi-schema";

const entryId = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const ordinal = int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const maxTurns = 41;
export const TURN_PREVIEW_LENGTH = 160;

export const RouterTurnsQuerySchema = obj({
  turn: opt(ordinal),
  entryId: opt(entryId),
  limit: opt(int({ minimum: 1, maximum: maxTurns })),
});
export type RouterTurnsQuery = Static<typeof RouterTurnsQuerySchema>;

export const RouterTurnSchema = obj({
  turn: ordinal,
  entryId,
  at: num(),
  preview: str({ maxLength: TURN_PREVIEW_LENGTH }),
  bodyLength: ordinal,
  imageCount: opt(int({ minimum: 1 })),
});
export type RouterTurn = Static<typeof RouterTurnSchema>;

export const RouterTurnsPageSchema = obj({
  conversationId: int({ minimum: 1 }),
  through: ordinal,
  total: ordinal,
  firstEntryId: nullable(entryId),
  focus: nullable(ordinal),
  rows: arr(RouterTurnSchema, { maxItems: maxTurns }),
});
export type RouterTurnsPage = Static<typeof RouterTurnsPageSchema>;
