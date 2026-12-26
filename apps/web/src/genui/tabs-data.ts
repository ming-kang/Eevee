/** What tells panels apart: their own value where they have one, or else their place. */
export function panelIds(
  panels: readonly { readonly key: string | null; readonly value?: string }[],
): string[] {
  const used = new Set<string>();
  return panels.map(({ key, value }) => {
    if (value === undefined || used.has(value)) return `key:${key}`;
    used.add(value);
    return `value:${value}`;
  });
}
