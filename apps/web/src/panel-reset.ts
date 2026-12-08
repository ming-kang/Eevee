export function resetKeysChanged(
  previous: readonly unknown[] = [],
  current: readonly unknown[] = [],
): boolean {
  return (
    previous.length !== current.length || previous.some((key, i) => !Object.is(key, current[i]))
  );
}
