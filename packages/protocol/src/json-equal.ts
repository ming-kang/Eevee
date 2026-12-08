export function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray || bIsArray) {
    if (!aIsArray || !bIsArray || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  let countA = 0;
  for (const key in recA) {
    if (!Object.hasOwn(recA, key)) continue;
    const valA = recA[key];
    if (valA === undefined) continue;
    countA++;
    if (!Object.hasOwn(recB, key)) return false;
    const valB = recB[key];
    if (valB === undefined || !deepEqualJson(valA, valB)) return false;
  }
  let countB = 0;
  for (const key in recB) {
    if (Object.hasOwn(recB, key) && recB[key] !== undefined) countB++;
  }
  return countA === countB;
}
