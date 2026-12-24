import { type Catalog, checkItems, checkProp, closest, isStyle } from "./catalog.ts";
import { patternNames } from "./check.ts";
import type { Program } from "./compile.ts";
import { compile } from "./compile.ts";
import {
  type Diagnostic,
  GenuiError,
  locate,
  losesContent,
  type Phase,
  toGenuiError,
} from "./errors.ts";
import { failedElement, Interpreter } from "./interpreter.ts";
import { LIMITS } from "./limits.ts";
import { createStateStore, type StateStore } from "./state.ts";
import {
  Builtin,
  Closure,
  describe,
  Element,
  Env,
  FAILED_TAG,
  FRAGMENT,
  importValue,
  isCallable,
  isRecord,
  Namespace,
  Poison,
  type Rec,
  record,
  toStateValue,
  UNKNOWN,
} from "./values.ts";

export type ViewNode =
  | string
  | { tag: string; key?: string; props: Record<string, unknown>; children: ViewNode[] };

export interface Host {
  useTicket(id: string): unknown;
  draft(text: string): void;
  open(ref: string): void;
  copy(text: string): void;
}

export interface RenderOptions {
  state: StateStore;
  host: Host;
  catalog?: Catalog;
  replacements?: Readonly<Record<string, string>>;
  locale?: string;
  onDiagnostic?: (diagnostic: Diagnostic) => void;
}

export { FAILED_TAG };
export const UNKNOWN_TAG = "#unknown";
const viewNodes = new WeakSet<object>();

// Program records can imitate the shape of a view node; only nodes made here are genuine.
export function isViewNode(value: unknown): value is ViewNode {
  return typeof value === "object" && value !== null && viewNodes.has(value);
}

export function render(
  program: Program,
  options: RenderOptions,
): { tree: ViewNode; diagnostics: Diagnostic[] } {
  return new Renderer(program, options).render();
}

export const isEmptyView = (tree: ViewNode) =>
  typeof tree === "string" || tree.children.length === 0;
export const isOverBudget = (diagnostics: readonly Diagnostic[]) =>
  diagnostics.some(({ phase }) => phase === "budget");

export type Checked = {
  readonly shown: "whole" | "partly" | "source";
  readonly diagnostics: readonly Diagnostic[];
};

/** Renders once with every Ticket unknown, so both sides of a condition on one are checked. */
export function check(
  source: string,
  { catalog, replacements }: Pick<RenderOptions, "catalog" | "replacements"> = {},
): Checked {
  const program = compile(source);
  if (!program.ok) return { shown: "source", diagnostics: program.diagnostics };
  const host: Host = { useTicket: () => UNKNOWN, draft() {}, open() {}, copy() {} };
  const { tree, diagnostics } = render(program, {
    state: createStateStore(),
    host,
    catalog,
    replacements,
  });
  if (isEmptyView(tree) || isOverBudget(diagnostics)) return { shown: "source", diagnostics };
  return { shown: diagnostics.some(losesContent) ? "partly" : "whole", diagnostics };
}

const textOf = (node: ViewNode): string =>
  typeof node === "string" ? node : node.children.map(textOf).join("");

class Renderer {
  readonly program: Program;
  readonly options: RenderOptions;
  readonly vm: Interpreter;
  readonly diagnostics: Diagnostic[] = [];
  readonly seen = new Set<string>();
  readonly problems = new Map<string, string>();
  readonly exporting = new Set<unknown>();
  writes = new Map<string, unknown>();
  actions: (() => void)[] = [];
  readonly tickets = new Set<string>();
  clicking = false;
  live = false;
  cells = 0;
  chars = 0;
  nodes = 0;
  inspected = 0;
  readonly paths = new Set<string>();

  constructor(program: Program, options: RenderOptions) {
    this.program = program;
    this.options = options;
    this.vm = new Interpreter(program.source, (error) => this.report(error));
    this.vm.locale = options.locale;
  }

  report({ phase, message, offset }: GenuiError): void {
    const id = `${phase}:${offset}:${message}`;
    if (this.seen.has(id) || this.seen.size >= LIMITS.diagnostics) return;
    this.seen.add(id);
    const diagnostic = locate(this.program.source, { phase, message, offset });
    if (this.live) this.options.onDiagnostic?.(diagnostic);
    else this.diagnostics.push(diagnostic);
  }

  render(): { tree: ViewNode; diagnostics: Diagnostic[] } {
    let children: ViewNode[] = [];
    try {
      children = this.vm.run("render", LIMITS.renderSteps, () => {
        const env = this.environment();
        const roots = this.program.view.map((node) =>
          this.vm.isolate(() => this.vm.eval(node, env), failedElement(node.start)),
        );
        const out: ViewNode[] = [];
        roots.forEach((root, index) => {
          this.flatten(root, String(index), out, 0);
        });
        for (const value of this.vm.speculative) this.flatten(value, "?", [], 0);
        return out;
      });
    } catch (error) {
      this.report(toGenuiError(error));
    }
    this.live = true;
    return {
      tree: this.node(FRAGMENT, undefined, record(), children),
      diagnostics: this.diagnostics,
    };
  }

  environment(): Env {
    const env = new Env();
    const { vm } = this;
    this.hostBindings(env);
    for (const statement of this.program.statements) {
      if (statement.kind === "function")
        env.declare(statement.name, new Closure(statement.node, env));
    }
    for (const statement of this.program.statements) {
      if (statement.kind === "function") continue;
      let done = false;
      vm.isolate(() => {
        vm.at = statement.offset;
        if (statement.kind === "const")
          vm.bind(statement.pattern, vm.eval(statement.init, env), env, false);
        else {
          const value = this.options.state.init(statement.name, statement.revision, () => {
            const initial = statement.init ? vm.eval(statement.init, env) : undefined;
            return toStateValue(isCallable(initial) ? vm.call(initial, []) : initial, vm);
          });
          env.declare(statement.name, importValue(value, vm));
          if (statement.setter)
            env.declare(statement.setter, this.setter(statement.name, statement.setter));
        }
        done = true;
      });
      if (done) continue;
      const names =
        statement.kind === "const"
          ? patternNames(statement.pattern).map(({ name }) => name)
          : [statement.name, statement.setter];
      for (const name of names) if (name) env.declare(name, new Poison());
    }
    return env;
  }

  setter(name: string, label: string): Builtin {
    return new Builtin(label, (vm, [next]) => {
      if (vm.mode !== "event")
        vm.fail(
          `${label} can only be called from an event handler, as in onClick={() => ${label}(...)}.`,
        );
      const current = this.writes.has(name)
        ? this.writes.get(name)
        : importValue(this.options.state.get(name), vm);
      this.writes.set(name, toStateValue(isCallable(next) ? vm.call(next, [current]) : next, vm));
      return undefined;
    });
  }

  hostBindings(env: Env): void {
    const { host } = this.options;
    const action = (name: string, run: (text: string) => void) =>
      [
        name,
        new Builtin(`eevee.${name}`, (vm, [value]) => {
          if (!this.clicking)
            vm.fail(
              `eevee.${name} can only be called from a Button's onClick, as in onClick={() => eevee.${name}(...)}.`,
            );
          if (typeof value !== "string" && typeof value !== "number")
            return vm.fail(`eevee.${name} needs text but got ${describe(value)}.`);
          const text = String(value);
          if (text.length > LIMITS.hostText)
            vm.fail(`eevee.${name} accepts at most ${LIMITS.hostText} characters.`);
          if (this.actions.length >= LIMITS.actionsPerClick)
            vm.fail("One click can call only one eevee action. Use separate buttons.");
          this.actions.push(() => run(text));
          return undefined;
        }),
      ] as const;
    env.declare(
      "eevee",
      new Namespace("eevee", [
        action("draft", (text) => host.draft(text)),
        action("open", (text) => host.open(text)),
        action("copy", (text) => host.copy(text)),
      ]),
    );
    env.declare(
      "useTicket",
      new Builtin("useTicket", (vm, [id]) => {
        if (id === UNKNOWN) return UNKNOWN;
        if (typeof id !== "string")
          return vm.fail(`useTicket needs a ticket id such as "t-1" but got ${describe(id)}.`);
        if (!/^[\w-]{1,64}$/.test(id)) return vm.fail('useTicket needs a ticket id such as "t-1".');
        vm.charge(20);
        this.tickets.add(id);
        if (this.tickets.size > LIMITS.tickets)
          return vm.fail(`One block can read at most ${LIMITS.tickets} Tickets.`);
        let ticket: unknown;
        try {
          ticket = host.useTicket(id);
        } catch {
          return vm.fail(`Ticket ${id} could not be read.`);
        }
        return importValue(ticket, vm);
      }),
    );
  }

  node(
    tag: string,
    key: string | undefined,
    props: Rec,
    children: ViewNode[],
  ): Exclude<ViewNode, string> {
    const node = key === undefined ? { tag, props, children } : { tag, key, props, children };
    viewNodes.add(node);
    return node;
  }

  emit(cells: number, chars: number): void {
    this.cells += cells;
    this.chars += chars;
    if (this.cells > LIMITS.outputCells)
      throw new GenuiError(
        "budget",
        `The view holds more than ${LIMITS.outputCells} values. Use less data.`,
        this.vm.at,
      );
    if (this.chars > LIMITS.outputChars)
      throw new GenuiError(
        "budget",
        `The view holds more than ${LIMITS.outputChars} characters. Show less text.`,
        this.vm.at,
      );
  }

  inspect(count: number): void {
    this.inspected += count;
    if (this.inspected > LIMITS.outputCells)
      throw new GenuiError(
        "budget",
        `The view holds more than ${LIMITS.outputCells} values. Use less data.`,
        this.vm.at,
      );
  }

  failed(path: string): ViewNode {
    return this.node(FAILED_TAG, path, record(), []);
  }

  // React drops or repeats siblings that share a key.
  unique(path: string, element: Element): string {
    if (!this.paths.has(path)) {
      this.paths.add(path);
      return path;
    }
    if (element.key !== undefined)
      this.report(
        new GenuiError(
          "catalog",
          `Two elements in one list share the key "${element.key}". Give each its own key.`,
          element.offset,
        ),
      );
    const next = `${path}~${this.nodes}`;
    this.paths.add(next);
    return next;
  }

  flatten(value: unknown, path: string, out: ViewNode[], depth: number): void {
    this.emit(1, 0);
    if (
      value === undefined ||
      value === null ||
      typeof value === "boolean" ||
      value === UNKNOWN ||
      value === ""
    )
      return;
    if (depth > LIMITS.outputDepth)
      throw new GenuiError(
        "budget",
        `The view is nested more than ${LIMITS.outputDepth} levels. Flatten it.`,
        this.vm.at,
      );
    if (typeof value === "string" || typeof value === "number") {
      const text = String(value);
      this.emit(0, text.length);
      if (typeof out.at(-1) === "string") out[out.length - 1] += text;
      else out.push(text);
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => {
        const key = item instanceof Element && item.key !== undefined ? `$${item.key}` : index;
        this.flatten(item, `${path}.${key}`, out, depth + 1);
      });
    } else if (value instanceof Element) {
      this.vm.at = value.offset;
      if (value.tag === FRAGMENT) this.children(value.children, path, out, depth);
      else out.push(this.element(value, path, depth));
    } else {
      const fix = isRecord(value)
        ? "Show one of its fields, or JSON.stringify(record)."
        : "Call it, or pass it as a prop.";
      this.report(
        new GenuiError("eval", `Cannot show ${describe(value)} as content. ${fix}`, this.vm.at),
      );
      out.push(this.element(failedElement(this.vm.at), path, depth));
    }
  }

  children(values: unknown[], path: string, out: ViewNode[], depth: number): void {
    values.forEach((child, index) => {
      const key = child instanceof Element && child.key !== undefined ? `$${child.key}` : index;
      this.flatten(child, `${path}.${key}`, out, depth + 1);
    });
  }

  element(element: Element, position: string, depth: number): ViewNode {
    const { tag, offset } = element;
    const { catalog } = this.options;
    const spec = catalog && Object.hasOwn(catalog, tag) ? catalog[tag] : undefined;
    this.nodes += 1;
    if (this.nodes > LIMITS.elements)
      throw new GenuiError(
        "budget",
        `The view has more than ${LIMITS.elements} elements. Show fewer rows.`,
        offset,
      );
    const path = this.unique(position, element);
    if (tag === FAILED_TAG) return this.failed(path);
    const children: ViewNode[] = [];
    this.children(element.children, path, children, depth);
    const problem = (message: string, phase: Phase = "catalog") =>
      this.report(new GenuiError(phase, message, offset));
    const unknown = (name: string, message: () => string) => {
      if (this.seen.size >= LIMITS.diagnostics) return;
      const id = `${tag} ${name}`;
      const text = this.problems.get(id) ?? message();
      this.problems.set(id, text);
      problem(text);
    };

    if (catalog && !spec) {
      unknown("", () => {
        const { replacements = {} } = this.options;
        if (Object.hasOwn(replacements, tag))
          return `<${tag}> does not exist. ${replacements[tag]}`;
        const suggestion = closest(tag, Object.keys(catalog));
        return `<${tag}> does not exist.${suggestion ? ` Did you mean <${suggestion}>?` : ` Available: ${Object.keys(catalog).join(", ")}.`}`;
      });
      return this.node(UNKNOWN_TAG, path, Object.assign(record(), { name: tag }), children);
    }

    const props = record();
    for (const name of Object.keys(element.props)) {
      const raw = element.props[name];
      this.emit(1, name.length);
      if (raw === undefined || raw === null) continue;
      if (!spec) {
        this.vm.isolate(() => {
          props[name] = this.export(raw, name, `${path}.${name}`, depth);
        });
        continue;
      }
      const propSpec = Object.hasOwn(spec.props, name) ? spec.props[name] : undefined;
      if (!propSpec) {
        unknown(name, () => {
          const names = Object.keys(spec.props);
          const suggestion = closest(name, names);
          return `<${tag}> has no ${name} prop.${suggestion ? ` Did you mean ${suggestion}?` : ` Available: ${names.join(", ") || "none"}.`}`;
        });
        continue;
      }
      const checked = checkProp(propSpec, raw, describe(raw));
      if ("problem" in checked) {
        problem(`${name} on <${tag}> ${checked.problem}.`, isStyle(propSpec) ? "style" : "catalog");
        continue;
      }
      if (checked.value === undefined) continue;
      const items: ReturnType<typeof checkItems> = propSpec.fields
        ? checkItems(propSpec, checked.value, element.props, (count) => this.inspect(count))
        : { value: checked.value };
      if (items.problem) problem(`${name} on <${tag}>: ${items.problem}.`);
      if (items.style) problem(`${name} on <${tag}>: ${items.style}.`, "style");
      if (items.value !== undefined)
        this.vm.isolate(() => {
          props[name] = this.export(items.value, name, `${path}.${name}`, depth);
        });
    }
    if (!spec) return this.node(tag, path, props, children);
    let usable = true;
    for (const [name, propSpec] of Object.entries(spec.props)) {
      if (!propSpec.required || props[name] !== undefined) continue;
      usable = false;
      if (element.props[name] == null && !element.open) problem(`<${tag}> needs the ${name} prop.`);
    }
    if (!usable) return this.failed(path);
    return this.node(
      tag,
      path,
      props,
      this.allowed(tag, spec.children ?? "any", children, path, problem),
    );
  }

  allowed(
    tag: string,
    rule: "none" | "text" | "any" | readonly string[],
    children: ViewNode[],
    path: string,
    problem: (message: string) => void,
  ): ViewNode[] {
    if (rule === "any") return children;
    return children.flatMap((child, index) => {
      const fits =
        typeof child === "string"
          ? rule === "text" || child.trim() === ""
          : child.tag === FAILED_TAG || (Array.isArray(rule) && rule.includes(child.tag));
      if (fits) return rule === "none" ? [] : [child];
      const got =
        typeof child === "string"
          ? "text"
          : `<${child.tag === UNKNOWN_TAG ? child.props.name : child.tag}>`;
      if (rule === "none") problem(`<${tag}> takes no children. Remove ${got} or use its props.`);
      else if (rule === "text") problem(`<${tag}> only takes text, not ${got}.`);
      else
        problem(`<${tag}> only takes ${rule.map((name) => `<${name}>`).join(", ")}, not ${got}.`);
      if (rule === "none") return [];
      return rule === "text" ? [textOf(child)] : [this.failed(`${path}.${index}!`)];
    });
  }

  export(value: unknown, name: string, path: string, viewDepth: number, depth = 0): unknown {
    this.emit(1, typeof value === "string" ? value.length : 0);
    if (value === UNKNOWN) return undefined;
    if (typeof value !== "object" || value === null) return value;
    if (isCallable(value)) return /^on[A-Z]/.test(name) ? this.handler(value, name) : undefined;
    if (value instanceof Element) {
      const out: ViewNode[] = [];
      this.flatten(
        value,
        value.key === undefined ? path : `${path}.$${value.key}`,
        out,
        viewDepth + 1,
      );
      return out.length === 1 ? out[0] : this.node(FRAGMENT, undefined, record(), out);
    }
    if (!Array.isArray(value) && !isRecord(value)) return undefined;
    if (this.exporting.has(value) || depth > 32)
      this.vm.fail(`${name} is nested too deeply or refers to itself.`);
    this.exporting.add(value);
    try {
      if (Array.isArray(value))
        return value.map((item, index) =>
          this.export(item, name, `${path}.${index}`, viewDepth, depth + 1),
        );
      const copy = record();
      for (const key of Object.keys(value)) {
        this.emit(0, key.length);
        copy[key] = this.export(value[key], key, `${path}.${key}`, viewDepth, depth + 1);
      }
      return copy;
    } finally {
      this.exporting.delete(value);
    }
  }

  handler(fn: Closure | Builtin, name: string): (...args: unknown[]) => void {
    const { vm } = this;
    return (...args) => {
      this.guard(() => {
        const saved = { writes: this.writes, actions: this.actions, clicking: this.clicking };
        const event = {
          writes: new Map<string, unknown>(),
          actions: [] as (() => void)[],
          clicking: name === "onClick",
        };
        Object.assign(this, event);
        try {
          vm.run("event", LIMITS.eventSteps, () =>
            vm.call(
              fn,
              args.map((arg) => importValue(arg, vm)),
            ),
          );
        } finally {
          Object.assign(this, saved);
        }
        this.commit("The change could not be shown.", () =>
          this.options.state.batch(() => {
            for (const [key, value] of event.writes) this.options.state.set(key, value);
          }),
        );
        for (const run of event.actions) this.commit("The action could not be completed.", run);
      });
    };
  }

  commit(failure: string, run: () => void): void {
    this.guard(() => {
      try {
        run();
      } catch {
        this.vm.fail(failure);
      }
    });
  }

  guard(action: () => void): void {
    try {
      action();
    } catch (error) {
      const failure = toGenuiError(error);
      this.seen.clear();
      if (!failure.silent) this.report(failure);
    }
  }
}
