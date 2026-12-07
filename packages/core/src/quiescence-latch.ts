export type QuiescenceSignals = {
  readonly routerActive: boolean;
  readonly workersActive: boolean;
  readonly pumpActive: boolean;
  readonly reportsPending: boolean;
};

export class QuiescenceLatch {
  #revision = 0;
  #confirmation = 0;
  #quiescent = false;

  get revision(): number {
    return this.#revision;
  }

  invalidate(): void {
    this.#revision++;
  }

  async update(signals: QuiescenceSignals, revision = this.#revision): Promise<boolean> {
    if (revision !== this.#revision) return false;
    if (
      signals.routerActive ||
      signals.workersActive ||
      signals.pumpActive ||
      signals.reportsPending
    ) {
      this.#confirmation++;
      this.#quiescent = false;
    } else if (!this.#quiescent) {
      const confirmation = this.#confirmation;
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      if (revision !== this.#revision) return false;
      if (confirmation === this.#confirmation) this.#quiescent = true;
    }
    return this.#quiescent;
  }
}
