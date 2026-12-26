import { type CheckedItem, isBuiltinName, type Reference, unknownName } from "./check.ts";
import { GenuiError } from "./errors.ts";

export type Availability = "late" | "dead";

export interface Names {
  /** Names without a usable value: "late" ones may still be declared by source to come. */
  readonly missing: ReadonlyMap<string, Availability>;
  readonly declared: ReadonlySet<string>;
  /** Where the views use them, in source order. */
  readonly uses: Readonly<Record<Availability, readonly number[]>>;
  readonly errors: readonly GenuiError[];
}

function setters(items: readonly CheckedItem[]): Map<string, string | undefined> {
  const found = new Map<string, string | undefined>();
  for (const { statements } of items)
    for (const statement of statements)
      if (statement.kind === "state") found.set(statement.name, statement.setter);
  return found;
}

/**
 * Finds the names a program can't use and everything that depends on them. `open` means more source
 * may follow; `cut` means some of it could not be read, so an undeclared name is no mistake of its own.
 */
export function resolveNames(
  items: readonly CheckedItem[],
  { open, cut }: { readonly open: boolean; readonly cut: boolean },
): Names {
  const errors: GenuiError[] = [];
  const missing = new Map<string, Availability>();
  const owners = new Map<string, CheckedItem>();
  const readers = new Map<string, CheckedItem[]>();
  const spoiled: string[] = [];

  function lose(name: string, availability: Availability) {
    if (missing.get(name) === "dead" || missing.get(name) === availability) return;
    missing.set(name, availability);
    spoiled.push(name);
  }
  const loseItem = ({ declared }: CheckedItem, availability: Availability) => {
    for (const { name } of declared) lose(name, availability);
  };

  for (const item of items) {
    for (const { name, offset } of item.declared) {
      const owner = owners.get(name);
      if (owner) {
        errors.push(
          new GenuiError("state", `${name} is declared twice. Rename one of them.`, offset),
        );
        loseItem(owner, "dead");
        loseItem(item, "dead");
      }
      owners.set(name, item);
    }
    if (item.errors.length > 0) loseItem(item, "dead");
  }

  const setterOf = setters(items);
  const reported = new Set<string>();
  const report = (name: string, message: string, offset: number) => {
    if (!reported.has(name)) errors.push(new GenuiError("eval", message, offset));
    reported.add(name);
  };
  const badWrites = new Set<Reference>();
  for (const item of items) {
    for (const reference of item.free) {
      const { name, offset, use } = reference;
      if (owners.has(name)) {
        const list = readers.get(name);
        if (list) list.push(item);
        else readers.set(name, [item]);
      } else if (use === "tag") continue;
      else if (!isBuiltinName(name)) {
        if (!open && !cut) report(name, unknownName(name), offset);
        lose(name, open ? "late" : "dead");
        loseItem(item, open ? "late" : "dead");
        continue;
      }
      if (use !== "write") continue;
      const setter = setterOf.get(name);
      const fix = setter ? `Call ${setter}(next) instead.` : "Use useState for values that change.";
      report(name, `${name} cannot be reassigned. ${fix}`, offset);
      badWrites.add(reference);
      loseItem(item, "dead");
    }
  }

  for (let name = spoiled.pop(); name !== undefined; name = spoiled.pop()) {
    const availability = missing.get(name) as Availability;
    for (const reader of readers.get(name) ?? []) loseItem(reader, availability);
  }

  const uses: Record<Availability, number[]> = { late: [], dead: [] };
  for (const { view, free } of items) {
    if (!view) continue;
    for (const reference of free) {
      if (reference.use === "tag" && !owners.has(reference.name)) continue;
      const availability = badWrites.has(reference) ? "dead" : missing.get(reference.name);
      if (availability) uses[availability].push(reference.offset);
    }
  }
  for (const offsets of Object.values(uses)) offsets.sort((a, b) => a - b);
  return { missing, declared: new Set(owners.keys()), uses, errors };
}

/** Whether a sorted list has an offset in [start, end). */
export function within(offsets: readonly number[], start: number, end: number): boolean {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((offsets[middle] as number) < start) low = middle + 1;
    else high = middle;
  }
  return low < offsets.length && (offsets[low] as number) < end;
}
