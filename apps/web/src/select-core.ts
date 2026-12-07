export type SelectOption<T extends string = string> = {
  readonly value: T;
  readonly label: string;
  readonly hint?: string;
  readonly title?: string;
};

export function filterSelectOptions<T extends string>(
  options: readonly SelectOption<T>[],
  query: string,
): SelectOption<T>[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...options];
  return options.filter((option) =>
    [option.label, option.value, option.hint ?? ""].some((part) =>
      part.toLowerCase().includes(needle),
    ),
  );
}

export function nextSelectIndex(key: string, current: number, count: number): number | undefined {
  if (count <= 0) return undefined;
  switch (key) {
    case "ArrowDown":
      return current < 0 ? 0 : (current + 1) % count;
    case "ArrowUp":
      return current < 0 ? count - 1 : (current - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return undefined;
  }
}
