import {
  type CheckedItem,
  checkItem,
  isBuiltinName,
  type Statement,
  unknownName,
} from "./check.ts";
import { type Diagnostic, GenuiError, locate, toGenuiError } from "./errors.ts";
import { LIMITS } from "./limits.ts";
import { type AstNode, parseItem, skipGap } from "./parser.ts";

export interface Program {
  ok: boolean;
  diagnostics: Diagnostic[];
  pending: string;
  source: string;
  statements: Statement[];
  view: AstNode[];
  states: string[];
  tickets: string[];
}

export function compile(source: string, options: { partial?: boolean } = {}): Program {
  try {
    return compileSource(source, options.partial === true);
  } catch (error) {
    return finish(source, [], [toGenuiError(error)], source);
  }
}

function compileSource(source: string, partial: boolean): Program {
  if (source.length > LIMITS.sourceChars) {
    const message = `The block has ${source.length} characters; the limit is ${LIMITS.sourceChars}. Shorten the data or split the block.`;
    return finish(source, [], [new GenuiError("budget", message, 0)], source);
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
      if (sawView && item.declared.length > 0) {
        item.errors.push(
          new GenuiError("unsupported", "Move declarations above the first JSX element.", position),
        );
      }
      sawView ||= parsed.node.type.startsWith("JSX") || item.view !== undefined;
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

  errors.push(...checkNames(items, partial || pending !== ""));
  if (!partial && errors.length === 0 && !sawView) {
    errors.push(
      new GenuiError(
        "syntax",
        "The block has no JSX. End it with a component such as <Card>...</Card>.",
        source.length,
      ),
    );
  }
  return finish(source, items, errors, pending);
}

function checkNames(items: CheckedItem[], incomplete: boolean): GenuiError[] {
  const errors: GenuiError[] = [];
  const declared = new Set<string>();
  const setters = new Map<string, string | undefined>();
  for (const item of items) {
    for (const { name, offset } of item.declared) {
      if (declared.has(name))
        errors.push(
          new GenuiError("state", `${name} is declared twice. Rename one of them.`, offset),
        );
      declared.add(name);
    }
    for (const statement of item.statements) {
      if (statement.kind === "state") setters.set(statement.name, statement.setter);
    }
  }
  const reported = new Set<string>();
  for (const { name, offset, write } of items.flatMap((item) => item.free)) {
    if (reported.has(name)) continue;
    const known = declared.has(name) || isBuiltinName(name);
    if (known && write) {
      const setter = setters.get(name);
      const fix = setter ? `Call ${setter}(next) instead.` : "Use useState for values that change.";
      errors.push(new GenuiError("state", `${name} cannot be reassigned. ${fix}`, offset));
    } else if (!known && !incomplete)
      errors.push(new GenuiError("eval", unknownName(name), offset));
    else continue;
    reported.add(name);
  }
  return errors;
}

function finish(
  source: string,
  items: CheckedItem[],
  errors: GenuiError[],
  pending: string,
): Program {
  const statements = items.flatMap((item) => item.statements);
  const diagnostics = errors
    .slice(0, LIMITS.diagnostics)
    .map(({ phase, message, offset }) => locate(source, { phase, message, offset }));
  return {
    ok: diagnostics.length === 0,
    diagnostics,
    pending,
    source,
    statements,
    view: items.flatMap((item) => item.view ?? []),
    states: statements.flatMap((statement) => (statement.kind === "state" ? statement.name : [])),
    tickets: [...new Set(items.flatMap((item) => item.tickets))],
  };
}
