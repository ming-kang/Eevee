import { type CheckedItem, checkItem, failedView, type Statement } from "./check.ts";
import { type Diagnostic, GenuiError, locate, toGenuiError } from "./errors.ts";
import { LIMITS } from "./limits.ts";
import { type Names, resolveNames } from "./names.ts";
import { type AstNode, parseItem, skipGap } from "./parser.ts";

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
  states: string[];
  tickets: string[];
  /** The names of the fields its own records are written with. */
  fields: ReadonlySet<string>;
  /** Components whose elements are complete enough to run. */
  tags: ReadonlySet<string>;
  names: Pick<Names, "missing" | "declared" | "uses">;
}

const NO_NAMES = resolveNames([], { open: false, cut: false });

export function compile(source: string, options: { partial?: boolean } = {}): Program {
  try {
    return compileSource(source, options.partial === true);
  } catch (error) {
    return finish(source, { errors: [toGenuiError(error)], pending: source });
  }
}

function compileSource(source: string, partial: boolean): Program {
  if (source.length > LIMITS.sourceChars) {
    const message = `The block has ${source.length} characters; the limit is ${LIMITS.sourceChars}. Shorten the data or split the block.`;
    return finish(source, { errors: [new GenuiError("budget", message, 0)], pending: source });
  }
  const items: CheckedItem[] = [];
  const errors: GenuiError[] = [];
  let pending = "";
  let sawView = false;
  let position = skipGap(source, 0);

  while (position < source.length) {
    if (partial && /^\/(?:\*|$)/.test(source.slice(position, position + 2))) {
      pending = source.slice(position);
      break;
    }
    const parsed = parseItem(source, position, partial);
    if (parsed.node) {
      const item = checkItem(source, parsed.node);
      // What was salvaged from a broken element is a preview, not a program to keep.
      if (parsed.kind === "error" && !partial) {
        item.view = failedView(parsed.node);
        item.free = [];
      }
      sawView ||= item.view !== undefined;
      items.push(item);
      errors.push(...item.errors);
    }
    if (parsed.kind !== "node") {
      if (parsed.kind === "error") errors.push(parsed.error);
      pending = source.slice(parsed.pending);
      break;
    }
    position = skipGap(source, parsed.end);
  }

  const names = resolveNames(items, { open: partial, cut: pending !== "" });
  errors.push(...names.errors);
  if (!partial && errors.length === 0 && !sawView) {
    errors.push(
      new GenuiError(
        "syntax",
        "The block has no JSX, so it shows nothing. Add a component such as <Text>...</Text>.",
        source.length,
      ),
    );
  }
  return finish(source, { items, errors, pending, names, open: partial });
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
  return {
    ok: errors.length === 0,
    fatal,
    open,
    diagnostics: fatal ? [fatal] : errors.slice(0, LIMITS.diagnostics).map(describe),
    pending,
    source,
    statements,
    view: items.flatMap((item) => item.view ?? []),
    states: statements.flatMap((statement) => (statement.kind === "state" ? statement.name : [])),
    tickets: [...new Set(items.flatMap((item) => item.tickets))],
    fields: new Set(items.flatMap((item) => item.fields)),
    tags: new Set(
      items.flatMap(({ free }) =>
        free.flatMap(({ name, use }) => (use === "tag" && !names.declared.has(name) ? [name] : [])),
      ),
    ),
    names,
  };
}
