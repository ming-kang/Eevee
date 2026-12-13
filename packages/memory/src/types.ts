import type { MemoryOrder, MemoryReportRef, MemorySource } from "@eevee/protocol";

export {
  MEMORY_SOURCES,
  type MemoryOrder,
  type MemoryReportRef,
  type MemoryReportStatus,
  type MemorySource,
} from "@eevee/protocol";

export type MemoryLeafDraft = {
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
};

export type MemoryLeafStatus = {
  readonly ready: boolean;
  readonly leafCount: number;
  readonly cursorEntryId: number;
  readonly projectionVersion: number;
};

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
