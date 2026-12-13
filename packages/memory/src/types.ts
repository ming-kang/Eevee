export const MEMORY_SOURCES = ["user", "assistant", "inbox", "report"] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];

export type MemoryReportStatus = "review" | "blocked" | "failed" | "stopped";

export type MemoryReportRef = {
  readonly status: MemoryReportStatus;
  readonly conversationId: number;
  readonly answerEntryId?: number;
};

export type MemoryLeafDraft = {
  readonly sourceKey: string;
  readonly entryId: number;
  readonly source: MemorySource;
  readonly at: number;
  readonly text: string;
  readonly ticketIds: readonly string[];
  readonly inboxId?: string;
  readonly report?: MemoryReportRef;
};

export type MemoryLeaf = MemoryLeafDraft & {
  readonly id: number;
  readonly tokens: number;
};

export type MemoryLeafStatus = {
  readonly ready: boolean;
  readonly leafCount: number;
  readonly cursorEntryId: number;
  readonly projectionVersion: number;
};

export type MemoryOrder = "newest" | "oldest";

export type MemoryLeafScan = {
  readonly sources?: readonly MemorySource[];
  readonly ticketId?: string;
  readonly since?: number;
  readonly until?: number;
  readonly order: MemoryOrder;
  readonly cursor?: number;
};

export type MemoryLeafBatch = {
  readonly leaves: readonly MemoryLeaf[];
  readonly cursorEntryId: number;
  readonly ready: boolean;
};

export interface MemoryLeafStore {
  status(): MemoryLeafStatus;
  getLeaf(id: number): MemoryLeaf | undefined;
  getLeaves(startId: number, count: number): MemoryLeaf[];
  scanLeaves(scan: MemoryLeafScan): Iterable<MemoryLeaf>;
  countBeforeEntry(entryId: number): number;
  appendBatch(batch: MemoryLeafBatch): void;
  reset(projectionVersion: number): void;
  close(): void;
}
