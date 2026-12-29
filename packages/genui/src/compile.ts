import { type CheckedItem, checkItem, failedView, type Statement } from "./check.ts";
import { type Diagnostic, GenuiError, locate, toGenuiError } from "./errors.ts";
import { LIMITS } from "./limits.ts";
import { type Names, resolveNames } from "./names.ts";
import { type AstNode, parseItem, type SettledChildren, skipGap } from "./parser.ts";

export interface Program {
  /** Nothing is wrong with the source. */
  ok: boolean;
  /** Why the program can't be run at all. */
  fatal: Diagnostic | undefined;
  /** More source may follow. */
  open: boolean;
  /** A bounded sample for people to read; `ok` and `fatal` cover every problem. */
  diagnostics: readonly Diagnostic[];
  pending: string;
  source: string;
  statements: Statement[];
  view: AstNode[];
  /** The names of the fields its own records are written with. */
  fields: ReadonlySet<string>;
  /** Elements complete enough to run whose name doesn't belong to a function of the program. */
  tags: ReadonlySet<string>;
  names: Pick<Names, "missing" | "declared" | "uses">;
}

const NO_NAMES = resolveNames([], { open: false, cut: false });

type Prefix = {
  source: string;
  end: number;
  items: CheckedItem[];
  preview: boolean;
  nested?: { start: number; children: SettledChildren };
  shown?: { program: Program; openEnd?: number };
};

/** Preview can return the previous program, including its source, until more of it can run. */
export function createCompiler({ preview = false } = {}): typeof compile {
  let prefix: Prefix | undefined;
  return (source, { partial = false } = {}) => {
    if (!prefix || !source.startsWith(prefix.source))
      prefix = { source: "", end: 0, items: [], preview };
    const result = run(source, partial, prefix);
    if (partial && !result.fatal) prefix.source = source;
    else prefix = undefined;
    return result;
  };
}

export function compile(source: string, options: { partial?: boolean } = {}): Program {
  return run(source, options.partial === true);
}

function run(source: string, partial: boolean, prefix?: Prefix): Program {
  try {
    return compileSource(source, partial, prefix);
  } catch (error) {
    return finish(source, { errors: [toGenuiError(error)], pending: source });
  }
}

function compileSource(source: string, partial: boolean, prefix?: Prefix): Program {
  if (source.length > LIMITS.sourceChars) {
    const message = `The block has ${source.length} characters; the limit is ${LIMITS.sourceChars}. Shorten the data or split the block.`;
    return finish(source, { errors: [new GenuiError("budget", message, 0)], pending: source });
  }
  const items = prefix?.items.slice() ?? [];
  const errors = items.flatMap((item) => item.errors);
  let pending = "";
  let position = skipGap(source, prefix?.end ?? 0);
  let openEnd: number | undefined;

  while (position < source.length) {
    if (partial && /^\/(?:\*|$)/.test(source.slice(position, position + 2))) {
      pending = source.slice(position);
      break;
    }
    const nested = prefix?.nested;
    const parsed = parseItem(
      source,
      position,
      partial,
      nested?.start === position ? nested.children : undefined,
    );
    if (prefix && parsed.kind === "open" && parsed.settled)
      prefix.nested = { start: position, children: parsed.settled };
    if (parsed.node) {
      // At EOF even trailing text can still change, e.g. an unfinished JSX entity.
      if (
        prefix?.preview &&
        parsed.kind === "open" &&
        parsed.pending < source.length &&
        items.length === prefix.items.length
      ) {
        openEnd = parsed.pending;
        if (prefix.shown?.openEnd === openEnd) return prefix.shown.program;
      }
      const item = checkItem(source, parsed.node);
      // What was salvaged from a broken element is a preview, not a program to keep.
      if (parsed.kind === "error" && !partial) {
        item.view = failedView(parsed.node);
        item.free = [];
        item.tags = [];
      }
      items.push(item);
      errors.push(...item.errors);
      // A token at EOF may grow. Reuse only a contiguous prefix whose lookahead is settled.
      if (
        prefix &&
        partial &&
        parsed.kind === "node" &&
        (parsed.reach < source.length || parsed.node.type.startsWith("JSX")) &&
        prefix.items.length === items.length - 1
      ) {
        prefix.items.push(item);
        prefix.end = parsed.end;
        prefix.shown = undefined;
        prefix.nested = undefined;
      }
    }
    if (parsed.kind !== "node") {
      if (parsed.kind === "error") errors.push(parsed.error);
      pending = source.slice(parsed.pending);
      break;
    }
    position = skipGap(source, parsed.end);
  }

  const stable =
    partial &&
    prefix?.preview &&
    !errors.length &&
    (items.length === prefix.items.length || openEnd !== undefined);
  if (stable && prefix.shown && prefix.shown.openEnd === openEnd) return prefix.shown.program;
  const names = resolveNames(items, { open: partial, cut: pending !== "" });
  errors.push(...names.errors);
  if (!partial && errors.length === 0 && !items.some((item) => item.view)) {
    errors.push(
      new GenuiError(
        "syntax",
        "The block has no JSX, so it shows nothing. Add a component such as <Text>...</Text>.",
        source.length,
      ),
    );
  }
  const program = finish(source, { items, errors, pending, names, open: partial });
  if (stable && program.ok) prefix.shown = { program, openEnd };
  return program;
}

function finish(
  source: string,
  {
    items = [],
    errors,
    pending,
    names = NO_NAMES,
    open = false,
  }: {
    items?: CheckedItem[];
    errors: GenuiError[];
    pending: string;
    names?: Names;
    open?: boolean;
  },
): Program {
  const statements = items
    .filter(({ declared }) => !declared.some(({ name }) => names.missing.has(name)))
    .flatMap((item) => item.statements);
  const describe = ({ phase, message, offset }: GenuiError) =>
    locate(source, { phase, message, offset });
  const budget = errors.find(({ phase }) => phase === "budget");
  const fatal = budget && describe(budget);
  const own = new Set(
    items.flatMap(({ declared }) => declared.flatMap(({ name, fn }) => (fn ? [name] : []))),
  );
  return {
    ok: errors.length === 0,
    fatal,
    open,
    diagnostics: fatal ? [fatal] : errors.slice(0, LIMITS.diagnostics).map(describe),
    pending,
    source,
    statements,
    view: items.flatMap((item) => item.view ?? []),
    fields: new Set(items.flatMap((item) => item.fields)),
    tags: new Set(
      items.flatMap(({ free, tags }) => [
        ...tags,
        ...free.flatMap(({ name, use }) => (use === "tag" && !own.has(name) ? [name] : [])),
      ]),
    ),
    names,
  };
}
