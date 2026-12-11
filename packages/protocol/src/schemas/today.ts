import {
  arr,
  bool,
  int,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
} from "@earendil-works/pi-schema";
import { TicketSchema } from "./ticket.ts";

export const TodayDateSchema = str({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" });
export type TodayDate = Static<typeof TodayDateSchema>;

export const TodayRevisionSchema = int({ minimum: 0 });

export const TodayNodeIdSchema = str({ pattern: "^n-[a-z0-9]{8}$" });
export type TodayNodeId = Static<typeof TodayNodeIdSchema>;

export const TodayTodoStateSchema = oneOf(["todo", "done"]);
export type TodayTodoState = Static<typeof TodayTodoStateSchema>;

export const TodayNodeSchema = obj({
  id: TodayNodeIdSchema,
  parentId: opt(TodayNodeIdSchema),
  text: str(),
  todo: opt(TodayTodoStateSchema),
  folded: opt(bool()),
});
export type TodayNode = Static<typeof TodayNodeSchema>;

export const TodayPageSchema = obj({
  date: TodayDateSchema,
  nodes: arr(TodayNodeSchema),
  revision: TodayRevisionSchema,
  updatedAt: num(),
});
export type TodayPage = Static<typeof TodayPageSchema>;

export const TodaySummarySchema = obj({
  date: TodayDateSchema,
  revision: int({ minimum: 0 }),
  nodeCount: int({ minimum: 0 }),
  openTodos: int({ minimum: 0 }),
  updatedAt: num(),
});
export type TodaySummary = Static<typeof TodaySummarySchema>;

export const EditTodayRequestSchema = obj({
  nodeId: opt(TodayNodeIdSchema),
  parentId: opt(nullable(TodayNodeIdSchema)),
  after: opt(nullable(TodayNodeIdSchema)),
  text: opt(str()),
  todo: opt(nullable(TodayTodoStateSchema)),
  folded: opt(bool()),
  remove: opt(bool()),
  recursive: opt(bool()),
  moveToDate: opt(TodayDateSchema),
  expectedRevision: opt(TodayRevisionSchema),
});
export type EditTodayRequest = Static<typeof EditTodayRequestSchema>;

export const TodayPageResponseSchema = obj({ page: TodayPageSchema });
export type TodayPageResponse = Static<typeof TodayPageResponseSchema>;

export const ListTodayResponseSchema = obj({ pages: arr(TodaySummarySchema) });
export type ListTodayResponse = Static<typeof ListTodayResponseSchema>;

export const TodaySearchMatchSchema = obj({ date: TodayDateSchema, node: TodayNodeSchema });
export type TodaySearchMatch = Static<typeof TodaySearchMatchSchema>;

export const SearchTodayResponseSchema = obj({ matches: arr(TodaySearchMatchSchema) });
export type SearchTodayResponse = Static<typeof SearchTodayResponseSchema>;

export const ConvertTodayNodeRequestSchema = obj({
  nodeId: TodayNodeIdSchema,
  send: opt(bool()),
  expectedRevision: opt(TodayRevisionSchema),
});
export type ConvertTodayNodeRequest = Static<typeof ConvertTodayNodeRequestSchema>;

export const ConvertTodayNodeResponseSchema = obj({ page: TodayPageSchema, ticket: TicketSchema });
export type ConvertTodayNodeResponse = Static<typeof ConvertTodayNodeResponseSchema>;
