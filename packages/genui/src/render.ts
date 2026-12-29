import { hasGap, isBlank } from "./blank.ts";
import {
  type Catalog,
  type ChildRule,
  type Clash,
  type ComponentSpec,
  checkItems,
  checkProp,
  closest,
  isStyle,
  MAYBE,
} from "./catalog.ts";
import { FAILED_ITEM, patternNames } from "./check.ts";
import type { Program } from "./compile.ts";
import {
  type Diagnostic,
  GenuiError,
  locate,
  losesContent,
  type Phase,
  toGenuiError,
} from "./errors.ts";
import { fileLinks } from "./image-ref.ts";
import { failedElement, Interpreter, type Misreads } from "./interpreter.ts";
import { LIMITS } from "./limits.ts";
import type { StateStore } from "./state.ts";
import { isTicketId } from "./ticket.ts";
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
  UNKNOWN_TAG,
} from "./values.ts";

export type ViewNode =
  string | { tag: string; key?: string; props: Record<string, unknown>; children: ViewNode[] };

export interface Host {
  useTicket(id: string): unknown;
  draft(text: string): void;
  open(ref: string): void;
  copy(text: string): void;
  /** Asked before an event with an action changes anything. Without it, actions are accepted. */
  accepts?(): boolean;
}

export type Refusal = "host" | "program";

export interface RenderOptions {
  state: StateStore;
  host: Host;
  catalog?: Catalog;
  replacements?: Readonly<Record<string, string>>;
  locale?: string;
  onDiagnostic?: (diagnostic: Diagnostic) => void;
  /** An event was dropped whole: the host takes no actions now, or the program has mistakes. */
  onRefused?: (by: Refusal) => void;
}

/** "source" means there is nothing useful to show in place of the program's text. */
export type Shown = "whole" | "partly" | "source";
export type Rendered = {
  readonly tree: ViewNode;
  /** Problems of the source and of this run. */
  readonly diagnostics: readonly Diagnostic[];
  readonly shown: Shown;
};

export { FAILED_TAG, UNKNOWN_TAG };

type ViewElement = Exclude<ViewNode, string>;
/** Why nothing stands for an element: more source decides about it, or it has nothing to show. */
type Absent = "waiting" | "hidden";

const viewNodes = new WeakSet<object>();

// Program records can imitate the shape of a view node; only nodes made here are genuine.
export function isViewNode(value: unknown): value is ViewNode {
  return typeof value === "object" && value !== null && viewNodes.has(value);
}

export const render = (program: Program, options: RenderOptions): Rendered =>
  new Renderer(program, options).render();

/** Shows its other children while one is still to come. */
const isContainer = (rule: ChildRule) => rule === "any" || typeof rule === "object";

const textOf = (node: ViewNode): string =>
  typeof node === "string" ? node : node.children.map(textOf).join("");

/** Whether an element can stay below a parent that takes this. A failed one does, as a gap. */
const accepts = (rule: ChildRule, { tag }: ViewElement) =>
  rule === "any" ||
  rule === "flow" ||
  (rule !== "none" && tag === FAILED_TAG) ||
  (Array.isArray(rule) && rule.includes(tag));

export class Renderer {
  readonly program: Program;
  readonly options: RenderOptions;
  readonly clash: Clash;
  readonly vm: Interpreter;
  /** Apart, so that many problems of style can't crowd out the ones that matter. */
  readonly found = { content: [] as Diagnostic[], style: [] as Diagnostic[] };
  readonly seen = { content: new Set<string>(), style: new Set<string>() };
  /** Something the block should show is missing. Decides what is shown and what may use the host. */
  lost: boolean;
  fatal: Diagnostic | undefined;
  readonly problems = new Map<string, string>();
  readonly exporting = new Set<unknown>();
  writes = new Map<string, unknown>();
  actions: (() => void)[] = [];
  readonly tickets = new Set<string>();
  readonly images = new Set<string>();
  /** The files its source names. What a block reads or is told can't ask for others. */
  readonly links: ReadonlySet<string>;
  clicking = false;
  live = false;
  waiting = false;
  /** What is shown here depends on an unknown value. */
  unsure = false;
  /** The value may never be shown here, so it needn't be content. */
  guessing = false;
  /** What the parent of the current elements takes. */
  rule: ChildRule | undefined = "any";
  readonly given = new WeakMap<object, Rec>();
  cells = 0;
  chars = 0;
  nodes = 0;
  inspected = 0;
  readonly paths = new Set<string>();

  constructor(
    program: Program,
    options: RenderOptions,
    clash: Clash = () => true,
    misreads?: Misreads,
  ) {
    this.clash = clash;
    this.program = program;
    this.options = options;
    this.lost = !program.ok;
    this.fatal = program.fatal;
    this.links = new Set(fileLinks(program.source));
    this.vm = new Interpreter(program.source, (error) => this.report(error));
    this.vm.locale = options.locale;
    this.vm.fields = program.fields;
    this.vm.misreads = misreads;
    this.vm.uses = program.names.uses;
  }

  report({ phase, message, offset }: GenuiError): void {
    const kind = losesContent({ phase }) ? "content" : "style";
    const located = () => locate(this.program.source, { phase, message, offset });
    if (!this.live) {
      if (kind === "content") this.lost = true;
      if (phase === "budget") this.fatal ??= located();
    }
    const id = `${phase}:${offset}:${message}`;
    const seen = this.seen[kind];
    if (seen.has(id) || seen.size >= LIMITS.diagnostics) return;
    seen.add(id);
    if (this.live) this.options.onDiagnostic?.(located());
    else this.found[kind].push(located());
  }

  render(): Rendered {
    const children = this.fatal ? [] : this.run();
    this.live = true;
    const tree = this.node(FRAGMENT, undefined, record(), children);
    if (this.fatal) return { tree, diagnostics: [this.fatal], shown: "source" };
    const { content, style } = this.found;
    const diagnostics = [...this.program.diagnostics, ...content, ...style].slice(
      0,
      LIMITS.diagnostics,
    );
    if (!this.unsure && this.blank(tree, this.program.open)) {
      const ids = [...this.tickets].filter(isTicketId);
      if (this.lost || this.program.open || !ids.length || !this.options.catalog?.Ticket)
        return { tree, diagnostics, shown: "source" };
      return { tree: this.ticketCards(ids), diagnostics, shown: "whole" };
    }
    return { tree, diagnostics, shown: this.lost ? "partly" : "whole" };
  }

  blank(node: ViewNode, begun = false): boolean {
    return isBlank(node, this.options.catalog ?? {}, begun);
  }

  run(): ViewNode[] {
    try {
      return this.vm.run("render", LIMITS.renderSteps, () => {
        const env = this.environment();
        const roots = this.program.view.map((node) =>
          node.type === FAILED_ITEM
            ? failedElement(node.start)
            : this.vm.isolate(() => this.vm.eval(node, env), failedElement(node.start)),
        );
        const out: ViewNode[] = [];
        roots.forEach((root, index) => {
          this.flatten(root, String(index), out, 0);
        });
        const { unsure } = this;
        const maybe: ViewNode[] = [];
        this.guessing = true;
        // The dry run sees an alternate branch on its own, without its parent.
        this.rule = undefined;
        for (const value of this.vm.speculative) this.flatten(value, "?", maybe, 0);
        this.rule = "any";
        this.guessing = false;
        this.unsure = unsure || maybe.some((node) => !this.blank(node));
        return out;
      });
    } catch (error) {
      this.report(toGenuiError(error));
      return [];
    }
  }

  environment(): Env {
    const env = new Env();
    const { vm } = this;
    this.hostBindings(env);
    const { missing, declared } = this.program.names;
    for (const [name, availability] of missing)
      env.declare(name, new Poison(availability === "late", declared.has(name)));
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
      }, undefined);
      if (done) continue;
      const names =
        statement.kind === "const"
          ? patternNames(statement.pattern).map(({ name }) => name)
          : [statement.name, statement.setter];
      for (const name of names) if (name) env.declare(name, new Poison(false));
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
        let found: unknown;
        try {
          found = host.useTicket(id);
        } catch {
          return vm.fail(`Ticket ${id} could not be read.`);
        }
        const ticket = importValue(found, vm);
        if (vm.misreads && isRecord(ticket)) this.close(ticket);
        return ticket;
      }),
    );
  }

  node(tag: string, key: string | undefined, props: Rec, children: ViewNode[]): ViewElement {
    const node = key === undefined ? { tag, props, children } : { tag, key, props, children };
    viewNodes.add(node);
    return node;
  }

  close(ticket: Rec): void {
    this.vm.shapes.set(ticket, "A Ticket");
    for (const [name, value] of Object.entries(ticket))
      if (isRecord(value)) this.vm.shapes.set(value, name);
  }

  ticketCards(ids: readonly string[]): ViewNode {
    const cards = ids.map((id) =>
      this.node("Ticket", id, Object.assign(record(), { href: `eevee:${id}` }), []),
    );
    return this.node(FRAGMENT, undefined, record(), cards);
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

  failed(path: string): ViewElement {
    this.lost = true;
    return this.node(FAILED_TAG, path, record(), []);
  }

  // React drops or repeats siblings that share a key.
  unique(path: string, element: Element): string {
    if (!this.paths.has(path)) {
      this.paths.add(path);
      return path;
    }
    const { key } = element;
    if (key !== undefined && this.clash(`${element.offset}:key:${key}`)) {
      const name = key.length > LIMITS.keyChars ? `${key.slice(0, LIMITS.keyChars)}…` : key;
      this.report(
        new GenuiError(
          "catalog",
          `Two elements in one list share the key "${name}". Give each its own key.`,
          element.offset,
        ),
      );
    }
    const next = `${path}~${this.nodes}`;
    this.paths.add(next);
    return next;
  }

  flatten(value: unknown, path: string, out: ViewNode[], depth: number): void {
    this.emit(1, 0);
    if (value === UNKNOWN) this.unsure = true;
    if (
      value === undefined ||
      value === null ||
      typeof value === "boolean" ||
      value === UNKNOWN ||
      value === ""
    )
      return;
    if (value instanceof Poison) {
      if (value.pending) this.waiting = true;
      else out.push(this.failed(path));
      return;
    }
    if (depth > LIMITS.outputDepth)
      throw new GenuiError(
        "budget",
        `The view is nested more than ${LIMITS.outputDepth} levels. Flatten it.`,
        this.vm.at,
      );
    if (
      this.rule === "flow" &&
      value instanceof Element &&
      value.tag === "br" &&
      !value.open &&
      !value.children.length &&
      !Object.keys(value.props).length
    )
      value = "\n";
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
      const { guessing } = this;
      this.guessing = false;
      this.vm.at = value.offset;
      if (value.tag === FRAGMENT) this.children(value.children, path, out, depth);
      else {
        const node = this.element(value, path, depth);
        if (node !== undefined) out.push(node);
      }
      this.guessing = guessing;
    } else if (!this.guessing) {
      const fix = isRecord(value)
        ? "Show one of its fields, or JSON.stringify(record)."
        : "Call it, or pass it as a prop.";
      this.report(
        new GenuiError("eval", `Cannot show ${describe(value)} as content. ${fix}`, this.vm.at),
      );
      out.push(this.failed(path));
    }
  }

  children(values: unknown[], path: string, out: ViewNode[], depth: number): void {
    values.forEach((child, index) => {
      const key = child instanceof Element && child.key !== undefined ? `$${child.key}` : index;
      this.flatten(child, `${path}.${key}`, out, depth + 1);
    });
  }

  element(element: Element, position: string, depth: number): ViewNode | undefined {
    const { waiting, unsure, rule } = this;
    this.waiting = false;
    this.unsure = false;
    const before = this.images.size;
    const built = this.build(element, position, depth);
    const node = typeof built === "object" ? built : undefined;
    const broken = node?.tag === FAILED_TAG || node?.tag === UNKNOWN_TAG;
    if (!node || broken || !accepts(rule ?? "any", node))
      for (const unseen of [...this.images].slice(before)) this.images.delete(unseen);
    this.waiting = waiting || built === "waiting";
    this.unsure = unsure || (this.unsure && !broken);
    this.rule = rule;
    return node;
  }

  /** Whether an element can do without the props that have no value: "wait" and "fail" say why not. */
  lacks({ props }: Element, spec: ComponentSpec, rule: ChildRule): "wait" | "fail" | undefined {
    let waits = false;
    for (const [name, value] of Object.entries(props)) {
      if (!(value instanceof Poison)) continue;
      const prop = Object.hasOwn(spec.props, name) ? spec.props[name] : undefined;
      if (!prop || isStyle(prop)) continue;
      if (!prop.required && !prop.strict && isContainer(rule)) {
        waits ||= value.pending && prop.awaited === true;
        continue;
      }
      if (!value.pending) return "fail";
      waits = true;
    }
    return waits ? "wait" : undefined;
  }

  build(element: Element, position: string, depth: number): ViewElement | Absent {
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
    const permitted = Array.isArray(this.rule) ? this.rule : undefined;
    if (permitted && !permitted.includes(tag)) {
      const qualified = permitted.find((name) => name.endsWith(`.${tag}`));
      if (qualified) {
        if (this.program.open && !spec) return "waiting";
        this.report(
          new GenuiError("catalog", `Use <${qualified}> here instead of <${tag}>.`, offset),
        );
        return this.failed(path);
      }
    }
    if (
      spec?.within &&
      this.rule !== undefined &&
      (!Array.isArray(this.rule) || !this.rule.includes(tag))
    ) {
      this.report(new GenuiError("catalog", `<${tag}> belongs inside <${spec.within}>.`, offset));
      return this.failed(path);
    }
    const rule = spec?.children ?? "any";
    const children: ViewNode[] = [];
    this.rule = rule;
    this.children(element.children, path, children, depth);
    this.rule = "any";
    const problem = (message: string, phase: Phase = "catalog") =>
      this.report(new GenuiError(phase, message, offset));
    const unknown = (name: string, message: () => string) => {
      this.lost = true;
      if (this.seen.content.size >= LIMITS.diagnostics) return;
      const id = `${tag} ${!spec && permitted ? permitted.join(",") : name}`;
      const text = this.problems.get(id) ?? message();
      this.problems.set(id, text);
      problem(text);
    };

    if (catalog && !spec) {
      if (this.program.open) return "waiting";
      unknown("", () => {
        const { replacements = {} } = this.options;
        if (Object.hasOwn(replacements, tag))
          return `<${tag}> does not exist. ${replacements[tag]}`;
        const candidates = permitted ?? Object.keys(catalog);
        const suggestion = closest(tag, candidates);
        return `<${tag}> does not exist.${suggestion ? ` Did you mean <${suggestion}>?` : ` Available: ${candidates.join(", ")}.`}`;
      });
      if (permitted) return this.failed(path);
      return this.node(UNKNOWN_TAG, path, Object.assign(record(), { name: tag }), children);
    }

    const lacks = spec && this.lacks(element, spec, rule);
    if (lacks) return lacks === "wait" ? "waiting" : this.failed(path);
    const props = record();
    const given = record();
    let image: string | undefined;
    let missingField: string | undefined;
    if (element.open) for (const name of Object.keys(spec?.props ?? {})) given[name] = MAYBE;
    for (const name of Object.keys(element.props)) {
      const raw = element.props[name];
      this.emit(1, name.length);
      given[name] = raw == null ? null : UNKNOWN;
      if (raw === undefined || raw === null || raw instanceof Poison) {
        if (raw == null && spec?.props[name]?.nullable) props[name] = null;
        continue;
      }
      if (!spec) {
        this.vm.isolate(() => {
          props[name] = this.export(raw, name, `${path}.${name}`, depth, tag);
        }, undefined);
        continue;
      }
      const propSpec = Object.hasOwn(spec.props, name) ? spec.props[name] : undefined;
      if (!propSpec) {
        unknown(name, () => {
          const hint = spec.unknownProp?.(name);
          if (hint) return hint;
          const names = Object.keys(spec.props);
          const suggestion = closest(name, names);
          return `<${tag}> has no ${name} prop.${suggestion ? ` Did you mean ${suggestion}?` : ` Available: ${names.join(", ") || "none"}.`}`;
        });
        continue;
      }
      const checked = checkProp(propSpec, raw, describe(raw));
      if ("problem" in checked) {
        problem(`${name} on <${tag}> ${checked.problem}.`, isStyle(propSpec) ? "style" : "catalog");
        if (propSpec.strict) return this.failed(path);
        continue;
      }
      if (checked.value === undefined) continue;
      if (propSpec.type === "image") {
        if (!this.links.has(String(checked.value))) {
          problem(
            `${name} on <${tag}> must be written out whole in the block, not put together or taken from an input or a Ticket.`,
          );
          continue;
        }
        image = String(checked.value);
      }
      const items: ReturnType<typeof checkItems> = propSpec.fields
        ? checkItems(
            propSpec,
            checked.value,
            element.props,
            (count) => this.inspect(count),
            (id) => this.clash(`${offset}:${name}:${id}`),
          )
        : { value: checked.value };
      if (items.problem) problem(`${name} on <${tag}>: ${items.problem}.`);
      missingField ??= items.missingField;
      if (items.style) problem(`${name} on <${tag}>: ${items.style}.`, "style");
      given[name] = items.value;
      if (items.value !== undefined)
        this.vm.isolate(() => {
          props[name] = this.export(items.value, name, `${path}.${name}`, depth, tag);
        }, undefined);
    }
    if (this.waiting && !isContainer(rule)) return "waiting";
    if (!spec) return this.node(tag, path, props, children);
    let usable = true;
    for (const [name, propSpec] of Object.entries(spec.props)) {
      if (!propSpec.required || props[name] !== undefined) continue;
      const raw = element.props[name];
      if (raw === UNKNOWN || (raw == null && element.open)) {
        this.unsure = true;
        continue;
      }
      usable = false;
      if (raw == null) problem(`<${tag}> needs the ${name} prop.`);
    }
    if (!usable) return this.failed(path);
    if (image !== undefined && !this.hasRoomFor(image)) {
      problem(`A block can show at most ${LIMITS.images} different images at a time.`);
      return this.failed(path);
    }
    const content = this.allowed(tag, rule, children, path, problem);
    const conflict = spec.check?.(
      given,
      content.flatMap<Rec>((child) => (typeof child === "object" && this.given.get(child)) || []),
      (id) => this.clash(`${offset}:${id}`),
    );
    if (conflict?.problem) problem(`<${tag}>: ${conflict.problem}.`);
    else if (missingField !== undefined) {
      const key = JSON.stringify(missingField.slice(0, LIMITS.keyChars));
      problem(
        `<${tag}>: no row has the field ${key}. Use a key from the data or null for missing values.`,
      );
    }
    for (const name of conflict?.drop ?? []) {
      if (spec.props[name]?.required) return this.failed(path);
      delete props[name];
    }
    if (spec.labelled && !this.unsure && content.every((child) => this.blank(child))) {
      if (this.program.open) return "waiting";
      if (content.every((child) => typeof child === "string"))
        problem(`<${tag}> needs a label, as in <${tag} ...>Copy</${tag}>.`);
      return this.failed(path);
    }
    if (spec.remark && content.every((child) => this.blank(child))) {
      const written = element.children.length > 0;
      if (this.program.open && (this.waiting || !written)) return "waiting";
      if (!written) problem(`<${tag}> needs something to show inside it.`);
      return !written || content.some(hasGap) ? this.failed(path) : "hidden";
    }
    const node = this.node(tag, path, props, content);
    this.given.set(node, given);
    return node;
  }

  hasRoomFor(image: string): boolean {
    const full = !this.images.has(image) && this.images.size >= LIMITS.images;
    if (full && this.clash("images")) return false;
    this.images.add(image);
    return true;
  }

  allowed(
    tag: string,
    rule: ChildRule,
    children: ViewNode[],
    path: string,
    problem: (message: string) => void,
  ): ViewNode[] {
    if (rule === "any" || rule === "flow") return children;
    return children.flatMap((child, index) => {
      const fits =
        typeof child === "string" ? rule === "text" || child.trim() === "" : accepts(rule, child);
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

  export(
    value: unknown,
    name: string,
    path: string,
    viewDepth: number,
    owner: string | undefined,
    depth = 0,
  ): unknown {
    this.emit(1, typeof value === "string" ? value.length : 0);
    if (value === UNKNOWN) return undefined;
    if (typeof value !== "object" || value === null) return value;
    if (isCallable(value))
      return /^on[A-Z]/.test(name)
        ? this.handler(value, owner === "Button" && name === "onClick")
        : undefined;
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
          this.export(item, name, `${path}.${index}`, viewDepth, undefined, depth + 1),
        );
      const copy = record();
      for (const key of Object.keys(value)) {
        this.emit(0, key.length);
        copy[key] = this.export(value[key], key, `${path}.${key}`, viewDepth, undefined, depth + 1);
      }
      return copy;
    } finally {
      this.exporting.delete(value);
    }
  }

  handler(fn: Closure | Builtin, buttonClick: boolean): (...args: unknown[]) => void {
    const { vm } = this;
    return (...args) => {
      this.guard(() => {
        const saved = { writes: this.writes, actions: this.actions, clicking: this.clicking };
        const event = {
          writes: new Map<string, unknown>(),
          actions: [] as (() => void)[],
          clicking: buttonClick,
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
        if (event.actions.length > 0 && !this.accepted()) return;
        this.commit("The change could not be shown.", () =>
          this.options.state.batch(() => {
            for (const [key, value] of event.writes) this.options.state.set(key, value);
          }),
        );
        for (const run of event.actions) this.commit("The action could not be completed.", run);
      });
    };
  }

  /** Decided before the event changes anything, so a click never half happens. */
  accepted(): boolean {
    const refusal = this.lost
      ? "program"
      : this.options.host.accepts?.() === false
        ? "host"
        : undefined;
    if (refusal) this.options.onRefused?.(refusal);
    return refusal === undefined;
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
      this.seen.content.clear();
      this.seen.style.clear();
      if (!failure.silent) this.report(failure);
    }
  }
}
