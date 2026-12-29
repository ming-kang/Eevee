import { isMoment } from "./dates.ts";
import { imageProblem } from "./image-ref.ts";
import { LIMITS } from "./limits.ts";
import { describe, Element, isRecord, type Rec, record, UNKNOWN } from "./values.ts";

const LINK = /^(?:https?:\/\/[^\s/?#]|eevee:[a-z])/i;

export type PropType =
  | "string"
  | "number"
  | "boolean"
  | "enum"
  | "paint"
  | "scalar"
  | "key"
  | "id"
  | "moment"
  | "array"
  | "series"
  | "function"
  | "link"
  | "image"
  | "any";

export interface FieldSpec {
  /** For text: it is all there is to see, so it can't be blank. */
  readonly visible?: boolean;
  readonly validate?: (text: string) => string | undefined;
  readonly min?: number;
  readonly max?: number;
  readonly type: PropType;
  readonly values?: readonly string[];
  readonly required?: boolean;
}

export interface PropSpec extends FieldSpec {
  readonly fields?: Readonly<Record<string, FieldSpec>>;
  /** A bare string or number stands for this field, which identifies each item. */
  readonly shorthand?: "key" | "value";
  // Sibling props that name the fields a component shows, for records with free-form fields.
  readonly shownBy?: readonly string[];
  /** The default allows more than a wrong value may have meant, so the element fails instead. */
  readonly strict?: boolean;
  /** An empty value says something other than leaving the prop out, and is passed on as null. */
  readonly nullable?: boolean;
  /** Without it the element would show something else, so it waits even if this is optional. */
  readonly awaited?: boolean;
}

export const MAYBE = Symbol("maybe");

export const isGiven = (value: unknown) =>
  value !== undefined && value !== null && value !== UNKNOWN && value !== MAYBE;

/** Whether parts with this identity, or too many of a kind, are certain to be shown at once. */
export type Clash = (id: string) => boolean;

export type Conflict = { readonly problem?: string; readonly drop: readonly string[] };

export interface ComponentSpec {
  readonly props: Readonly<Record<string, PropSpec>>;
  readonly unknownProp?: (name: string) => string | undefined;
  readonly children?: ChildRule;
  readonly within?: string;
  /** Its children say what it does, so it is not shown without any. */
  readonly labelled?: boolean;
  /** It only says something about its children, so without any to see it is left out. */
  readonly remark?: boolean;
  /**
   * Finds what is wrong with the props together, and which of them to leave out for it. Gets them,
   * and those of the children, as written: null when empty, MAYBE when an unknown spread may hold
   * them, and UNKNOWN when the value is not known yet or was already reported. Two parts with one
   * identity are a mistake only if `clash` says so.
   */
  readonly check?: (props: Rec, children: readonly Rec[], clash: Clash) => Conflict | undefined;
}

/** "flow" and "text" read as one sentence, so they are shown once every part is known. */
export type ChildRule = "none" | "text" | "flow" | "any" | readonly string[];

export type Catalog = Readonly<Record<string, ComponentSpec>>;

export type Checked = { value: unknown } | { problem: string };

export const isStyle = ({ type, required, strict }: PropSpec) =>
  (type === "enum" || type === "paint") && !required && !strict;

export const isRgbHex = (text: string): text is `#${string}` =>
  /^#[a-f\d]{3}(?:[a-f\d]{3})?$/i.test(text);

export function checkProp(spec: FieldSpec, value: unknown, kind: string): Checked {
  if (value === UNKNOWN) return { value: undefined };
  switch (spec.type) {
    case "any":
      return { value };
    case "scalar":
      if (
        typeof value === "string" ||
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))
      )
        return { value };
      return {
        problem: `expects text or a number but got ${typeof value === "number" ? value : kind}`,
      };
    case "key":
      if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value)))
        return { value };
      return {
        problem: `expects text or a number but got ${typeof value === "number" ? value : kind}`,
      };
    case "id":
      if (typeof value === "string" && value.trim() !== "") return { value };
      return { problem: `expects text that isn't empty, but got ${value === "" ? '""' : kind}` };
    case "moment": {
      if (isMoment(value)) return { value };
      const got = typeof value === "string" ? JSON.stringify(value.slice(0, 40)) : kind;
      return {
        problem: `expects a date such as "2027-01-06", a local time such as "2027-01-06T14:30", or a number, but got ${got}`,
      };
    }
    case "string": {
      if (typeof value !== "string" && typeof value !== "number") break;
      const text = String(value);
      if (spec.visible && text.trim() === "")
        return { problem: "expects text that can be seen, but it is blank" };
      const problem = spec.validate?.(text);
      return problem ? { problem } : { value: text };
    }
    case "number": {
      const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
      if (typeof number === "number" && Number.isFinite(number)) {
        if (spec.min !== undefined && number < spec.min)
          return { problem: `must be at least ${spec.min}, but got ${number}` };
        if (spec.max !== undefined && number > spec.max)
          return { problem: `must be at most ${spec.max}, but got ${number}` };
        return { value: number };
      }
      if (typeof number === "number")
        return {
          problem: `expects a finite number but got ${typeof value === "string" ? JSON.stringify(value.slice(0, 40)) : value}`,
        };
      break;
    }
    case "boolean":
      if (typeof value === "boolean") return { value };
      if (value === "true" || value === "false") return { value: value === "true" };
      break;
    case "paint":
    case "enum": {
      const values = spec.values ?? [];
      if (values.includes(value as string)) return { value };
      if (spec.type === "paint") {
        if (typeof value === "string" && isRgbHex(value)) return { value };
        return { problem: `must be a theme color (${values.join(", ")}) or #RGB or #RRGGBB` };
      }
      const got = typeof value === "string" ? JSON.stringify(value.slice(0, 40)) : kind;
      return { problem: `must be one of ${values.join(", ")}, not ${got}` };
    }
    case "array":
      if (Array.isArray(value)) return { value };
      break;
    case "series":
      if (!Array.isArray(value) || value.length < 2 || value.length > 256)
        return { problem: "needs an array of 2 to 256 readings" };
      if (!value.every((n) => n === null || n === UNKNOWN || Number.isFinite(n)))
        return { problem: "needs numbers or null for missing readings" };
      return { value };
    case "link":
      if (typeof value !== "string") break;
      if (LINK.test(value) && value.length <= LIMITS.linkChars) return { value };
      return {
        problem: `must be an http(s) URL or an eevee: link, not ${JSON.stringify(value.slice(0, 40))}`,
      };
    case "image": {
      if (typeof value !== "string") break;
      const problem = imageProblem(value);
      return problem === undefined ? { value } : { problem };
    }
    case "function":
      if (kind === "a function") return { value };
      return { problem: `expects a function such as () => ..., but got ${kind}` };
  }
  return {
    problem: `expects ${spec.type === "array" ? "an array" : spec.type === "image" ? "the link of an image file" : `a ${spec.type}`} but got ${kind}`,
  };
}

function fieldNames(value: unknown, inspect: (count: number) => void): string[] {
  inspect(1);
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((item) => fieldNames(item, inspect));
  return isRecord(value) && typeof value.key === "string" ? [value.key] : [];
}

const isContent = (value: unknown, inspect: (count: number) => void): boolean => {
  if (value === UNKNOWN || typeof value !== "object" || value === null || value instanceof Element)
    return true;
  if (!Array.isArray(value)) return false;
  inspect(value.length);
  return value.every((item) => !Array.isArray(item) && isContent(item, inspect));
};

// Rows and options reach components as they are, so a bad item is dropped here instead of crashing one.
export function checkItems(
  spec: PropSpec,
  value: unknown,
  siblings: Rec,
  inspect: (count: number) => void,
  clash: Clash,
): { value: unknown; problem?: string; style?: string; missingField?: string } {
  const single = !Array.isArray(value);
  const problems: string[] = [];
  const styles: string[] = [];
  const kept: unknown[] = [];
  const seen = new Set<unknown>();
  const keep = (item: unknown, at: string) => {
    const field = spec.shorthand;
    if (field) {
      const raw = isRecord(item) ? item[field] : item;
      if (isGiven(raw)) {
        const id = field === "key" ? String(raw) : raw;
        if (seen.has(id) && clash(JSON.stringify(id))) {
          problems.push(
            `${at}repeats ${field} ${JSON.stringify(id).slice(0, LIMITS.keyChars)}. Give each item a distinct ${field}`,
          );
          return;
        }
        seen.add(id);
      }
    }
    kept.push(item);
  };
  const shown = new Set(spec.shownBy?.flatMap((name) => fieldNames(siblings[name], inspect)));
  const missing = shown.size ? new Set(shown) : undefined;
  for (const [index, item] of (single ? [value] : (value as unknown[])).entries()) {
    const at = single ? "" : `item ${index + 1} `;
    inspect(1);
    if (item === UNKNOWN) {
      missing?.clear();
      continue;
    }
    if (spec.shorthand && (typeof item === "string" || typeof item === "number")) {
      keep(item, at);
      continue;
    }
    if (!isRecord(item)) {
      problems.push(
        `${at}must be a record${spec.shorthand ? " or text" : ""}, not ${describe(item)}`,
      );
      continue;
    }
    let next = item;
    let usable = true;
    const own = () => {
      if (next === item) next = Object.assign(record(), item);
      return next;
    };
    const drop = (name: string) => delete own()[name];
    for (const [name, field] of Object.entries(spec.fields ?? {})) {
      const raw = Object.hasOwn(item, name) ? item[name] : undefined;
      if (raw === undefined || raw === null || raw === UNKNOWN) {
        if (!field.required || raw === UNKNOWN) continue;
        problems.push(`${at}needs ${name}`);
        usable = false;
        continue;
      }
      const checked = checkProp(field, raw, describe(raw));
      if (!("problem" in checked)) {
        if (checked.value !== raw) own()[name] = checked.value;
        continue;
      }
      const cell = shown.has(name) && isContent(raw, inspect);
      if (cell && !field.required) continue;
      (isStyle(field) ? styles : problems).push(`${at}${name} ${checked.problem}`);
      if (field.required) usable = false;
      else if (!cell) drop(name);
    }
    const names = Object.keys(item);
    inspect(names.length);
    if (spec.shownBy) {
      for (const name of names) {
        missing?.delete(name);
        const cell = item[name];
        if (isContent(cell, inspect)) continue;
        if (shown.has(name))
          problems.push(
            `${at}${name.slice(0, LIMITS.keyChars)} must be text, a number, or elements, not ${describe(cell)}`,
          );
        drop(name);
      }
    }
    if (usable) keep(next, at);
  }
  const summary = ([first, ...more]: string[]) =>
    first && more.length > 0 ? `${first} (and ${more.length} more)` : first;
  return {
    value: single ? kept[0] : kept,
    problem: summary(problems),
    style: summary(styles),
    missingField: kept.length && !problems.length ? missing?.values().next().value : undefined,
  };
}

export function closest(name: string, candidates: string[]): string | undefined {
  const target = name.toLowerCase();
  let best: string | undefined;
  let bestDistance = Math.min(name.length - 1, Math.max(2, Math.floor(name.length / 3))) + 1;
  for (const candidate of candidates) {
    const distance = editDistance(target, candidate.toLowerCase());
    if (distance < bestDistance) [best, bestDistance] = [candidate, distance];
  }
  return best;
}

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 4 || a.length > 40) return Number.POSITIVE_INFINITY;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const swap = (previous[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1);
      row.push(Math.min(swap, (previous[j] as number) + 1, (row[j - 1] as number) + 1));
    }
    previous = row;
  }
  return previous.at(-1) as number;
}
