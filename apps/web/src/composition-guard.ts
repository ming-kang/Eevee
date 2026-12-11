const BOGUS_ENTER_WINDOW_MS = 500;

export function createCompositionGuard({
  webkit = /Apple/.test(globalThis.navigator?.vendor ?? ""),
  now = () => performance.now(),
} = {}) {
  let endedAt: number | undefined;
  return {
    markCompositionEnd() {
      if (webkit) endedAt = now();
    },
    swallowKeyDown(key: string) {
      if (endedAt === undefined) return false;
      const elapsed = now() - endedAt;
      endedAt = undefined;
      return key === "Enter" && elapsed < BOGUS_ENTER_WINDOW_MS;
    },
  };
}
