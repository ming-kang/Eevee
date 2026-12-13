import type {
  MemoryLeaf,
  MemoryLeafBatch,
  MemoryLeafScan,
  MemoryLeafStatus,
  MemoryLeafStore,
} from "./types.ts";

export function matchesScan(leaf: MemoryLeaf, scan: MemoryLeafScan): boolean {
  if (scan.sources !== undefined && !scan.sources.includes(leaf.source)) return false;
  if (scan.ticketId !== undefined && !leaf.ticketIds.includes(scan.ticketId)) return false;
  if (scan.since !== undefined && leaf.at < scan.since) return false;
  if (scan.until !== undefined && leaf.at > scan.until) return false;
  if (scan.cursor === undefined) return true;
  return scan.order === "newest" ? leaf.id < scan.cursor : leaf.id > scan.cursor;
}

export function assertBatchContinues(status: MemoryLeafStatus, batch: MemoryLeafBatch): void {
  batch.leaves.forEach((leaf, index) => {
    if (leaf.id !== status.leafCount + index) {
      throw new Error(
        `Memory leaf ${leaf.id} does not follow leaf ${status.leafCount + index - 1}`,
      );
    }
  });
  if (batch.cursorEntryId < status.cursorEntryId) {
    throw new Error("The memory cursor cannot move backwards");
  }
}

export class InMemoryLeafStore implements MemoryLeafStore {
  #leaves: MemoryLeaf[] = [];
  #cursorEntryId = 0;
  #ready = false;
  #projectionVersion: number;

  constructor(projectionVersion = 0) {
    this.#projectionVersion = projectionVersion;
  }

  status(): MemoryLeafStatus {
    return {
      ready: this.#ready,
      leafCount: this.#leaves.length,
      cursorEntryId: this.#cursorEntryId,
      projectionVersion: this.#projectionVersion,
    };
  }

  getLeaf(id: number): MemoryLeaf | undefined {
    return this.#leaves[id];
  }

  getLeaves(startId: number, count: number): MemoryLeaf[] {
    return this.#leaves.slice(Math.max(0, startId), Math.max(0, startId + count));
  }

  *scanLeaves(scan: MemoryLeafScan): Iterable<MemoryLeaf> {
    const ordered = scan.order === "newest" ? [...this.#leaves].reverse() : this.#leaves;
    for (const leaf of ordered) if (matchesScan(leaf, scan)) yield leaf;
  }

  countBeforeEntry(entryId: number): number {
    const index = this.#leaves.findIndex((leaf) => leaf.entryId >= entryId);
    return index === -1 ? this.#leaves.length : index;
  }

  appendBatch(batch: MemoryLeafBatch): void {
    assertBatchContinues(this.status(), batch);
    this.#leaves.push(...batch.leaves);
    this.#cursorEntryId = batch.cursorEntryId;
    this.#ready = batch.ready;
  }

  reset(projectionVersion: number): void {
    this.#leaves = [];
    this.#cursorEntryId = 0;
    this.#ready = false;
    this.#projectionVersion = projectionVersion;
  }

  close(): void {}
}
