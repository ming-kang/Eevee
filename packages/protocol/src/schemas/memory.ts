import {
  arr,
  bool,
  int,
  lit,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
  tuple,
  union,
} from "@earendil-works/pi-schema";

export const MEMORY_SOURCES = ["user", "assistant", "inbox", "report"] as const;
export const MEMORY_SEARCH_DEFAULT_LIMIT = 20;
export const MEMORY_SEARCH_MAX_LIMIT = 50;
export const MEMORY_ZOOM_MAX_AROUND = 10;

export const MemorySourceSchema = oneOf(MEMORY_SOURCES);
export type MemorySource = Static<typeof MemorySourceSchema>;

export const MemoryOrderSchema = oneOf(["newest", "oldest"]);
export type MemoryOrder = Static<typeof MemoryOrderSchema>;

export const MemoryReportStatusSchema = oneOf(["review", "blocked", "failed", "stopped"]);
export type MemoryReportStatus = Static<typeof MemoryReportStatusSchema>;

export const MemoryReportRefSchema = obj({
  status: MemoryReportStatusSchema,
  conversationId: int({ minimum: 1 }),
  answerEntryId: opt(int({ minimum: 1 })),
});
export type MemoryReportRef = Static<typeof MemoryReportRefSchema>;

export type MemoryLeafRefs = {
  readonly ticketIds: string[];
  readonly inboxId?: string;
  readonly report?: MemoryReportRef;
};

const leafRefs = {
  ticketIds: arr(str()),
  inboxId: opt(str()),
  report: opt(MemoryReportRefSchema),
};

export const RouterMemoryStatusSchema = obj({
  ready: bool(),
  leafCount: int({ minimum: 0 }),
  active: bool(),
  inFlight: int({ minimum: 0 }),
  pending: int({ minimum: 0 }),
  failed: int({ minimum: 0 }),
  lastError: opt(str()),
});
export type RouterMemoryStatus = Static<typeof RouterMemoryStatusSchema>;

export const MemorySearchHitSchema = obj({
  leafId: int({ minimum: 0 }),
  at: int(),
  source: MemorySourceSchema,
  ...leafRefs,
  length: int({ minimum: 0 }),
  snippet: str(),
  snippetStart: int({ minimum: 0 }),
  matches: arr(tuple([int({ minimum: 0 }), int({ minimum: 0 })])),
});
export type MemorySearchHit = Static<typeof MemorySearchHitSchema>;

export const MemorySearchResponseSchema = obj({
  hits: arr(MemorySearchHitSchema),
  nextCursor: opt(int({ minimum: 0 })),
});
export type MemorySearchResponse = Static<typeof MemorySearchResponseSchema>;

export const MemoryLeafPreviewSchema = obj({
  leafId: int({ minimum: 0 }),
  at: int(),
  source: MemorySourceSchema,
  preview: str(),
});
export type MemoryLeafPreview = Static<typeof MemoryLeafPreviewSchema>;

export const MemoryLeafPageSchema = obj({
  leafId: int({ minimum: 0 }),
  at: int(),
  source: MemorySourceSchema,
  ...leafRefs,
  text: str(),
  offset: int({ minimum: 0 }),
  length: int({ minimum: 0 }),
  nextOffset: opt(int({ minimum: 0 })),
});
export type MemoryLeafPage = Static<typeof MemoryLeafPageSchema>;

export const MemoryNodeStateSchema = oneOf(["ready", "pending", "blocked"]);
export type MemoryNodeState = Static<typeof MemoryNodeStateSchema>;

export const MemoryNodeFormSchema = oneOf(["raw", "concat", "summary"]);
export type MemoryNodeForm = Static<typeof MemoryNodeFormSchema>;

export const MemoryZoomNodeSchema = obj({
  span: str({ minLength: 1 }),
  head: str(),
  text: str(),
  state: MemoryNodeStateSchema,
  form: opt(MemoryNodeFormSchema),
});
export type MemoryZoomNode = Static<typeof MemoryZoomNodeSchema>;

export const MemoryZoomResponseSchema = union([
  obj({
    kind: lit("leaf"),
    leaf: MemoryLeafPageSchema,
    before: arr(MemoryLeafPreviewSchema),
    after: arr(MemoryLeafPreviewSchema),
  }),
  obj({ kind: lit("branch"), span: str({ minLength: 1 }), nodes: arr(MemoryZoomNodeSchema) }),
]);
export type MemoryZoomResponse = Static<typeof MemoryZoomResponseSchema>;

export const MemoryCompactionViewSchema = obj({
  entryId: int({ minimum: 1 }),
  at: int(),
  lines: arr(str()),
  opening: opt(str()),
});
export type MemoryCompactionView = Static<typeof MemoryCompactionViewSchema>;

export const MemoryOverviewResponseSchema = obj({
  status: RouterMemoryStatusSchema,
  usage: obj({ totalTokens: num({ minimum: 0 }), cost: num({ minimum: 0 }) }),
  nodes: arr(MemoryZoomNodeSchema),
  lastView: opt(MemoryCompactionViewSchema),
});
export type MemoryOverviewResponse = Static<typeof MemoryOverviewResponseSchema>;

export const MemoryReportReplySchema = obj({
  leafId: int({ minimum: 0 }),
  conversationId: int({ minimum: 1 }),
  entryId: int({ minimum: 1 }),
  at: int(),
  text: str(),
});
export type MemoryReportReply = Static<typeof MemoryReportReplySchema>;

export const MemoryUpdatedFrameSchema = obj({
  leafCount: int({ minimum: 0 }),
  pendingCount: int({ minimum: 0 }),
  failedCount: int({ minimum: 0 }),
});
export type MemoryUpdatedFrame = Static<typeof MemoryUpdatedFrameSchema>;

export const MemorySearchQuerySchema = obj({
  query: opt(str()),
  sources: opt(arr(MemorySourceSchema)),
  ticketId: opt(str({ minLength: 1 })),
  since: opt(str({ minLength: 1 })),
  until: opt(str({ minLength: 1 })),
  order: opt(MemoryOrderSchema),
  limit: opt(int({ minimum: 1, maximum: MEMORY_SEARCH_MAX_LIMIT })),
  cursor: opt(int({ minimum: 0 })),
});
export type MemorySearchQuery = Static<typeof MemorySearchQuerySchema>;

export const MemoryZoomQuerySchema = obj({
  span: str({ minLength: 1 }),
  around: opt(int({ minimum: 0, maximum: MEMORY_ZOOM_MAX_AROUND })),
  offset: opt(int({ minimum: 0 })),
});
export type MemoryZoomQuery = Static<typeof MemoryZoomQuerySchema>;
