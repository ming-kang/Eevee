import { arrayMethods } from "./builtins/array.ts";
import { globals } from "./builtins/globals.ts";
import { numberMethods, stringMethods } from "./builtins/text.ts";
import { isBuiltinName } from "./check.ts";
import { GenuiError } from "./errors.ts";
import { CHARS_PER_STEP, ERROR_STEPS, LIMITS } from "./limits.ts";
import { type Names, within } from "./names.ts";
import { type AstNode, jsxName } from "./parser.ts";
import {
  Builtin,
  Closure,
  describe,
  Element,
  Env,
  FAILED_TAG,
  FRAGMENT,
  hash,
  isCallable,
  isRecord,
  Namespace,
  Poison,
  type Rec,
  record,
  UNKNOWN,
} from "./values.ts";

export type Mode = "idle" | "render" | "event";
/** For a field that no Ticket has: "report" it, or "ignore" it as the page does, to see what is left. */
export type Misreads = "report" | "ignore";
type Jump = "continue" | "break" | "return";
/** With `returned` but no "return", an unknown condition decides whether the value is returned. */
type Completion = { jump?: Jump; returned?: { value: unknown } } | undefined;

export class Interpreter {
  readonly source: string;
  readonly report: (error: GenuiError) => void;
  readonly speculative: unknown[] = [];
  /** Records that have no other fields than their own, with the name to report them by. */
  readonly shapes = new WeakMap<object, string>();
  /** Records that stand for one of two, so they can't be told apart from either. */
  readonly blends = new WeakSet<object>();
  misreads: Misreads | undefined;
  /** The fields read of those records that they don't have. */
  readonly misread = new Set<string>();
  /** Fields that other records have: a program may tell the two apart by reading one of both. */
  fields: ReadonlySet<string> = new Set();
  readonly formatters = new Map<string, Intl.NumberFormat | Intl.Collator>();
  mode: Mode = "idle";
  steps = 0;
  depth = 0;
  calls = 0;
  elements = 0;
  at = 0;
  locale: string | undefined;
  uses: Names["uses"] = { late: [], dead: [] };

  constructor(source: string, report: (error: GenuiError) => void) {
    this.source = source;
    this.report = report;
  }

  run<T>(mode: Mode, steps: number, action: () => T): T {
    const saved = {
      mode: this.mode,
      steps: this.steps,
      depth: this.depth,
      calls: this.calls,
      elements: this.elements,
      at: this.at,
    };
    Object.assign(this, { mode, steps, depth: 0, calls: 0, elements: 0 });
    try {
      return action();
    } finally {
      Object.assign(this, saved);
    }
  }

  charge(steps: number): void {
    this.steps = steps >= 0 ? this.steps - steps : -1;
    if (this.steps < 0) {
      throw new GenuiError(
        "budget",
        "The program does too much work. Use less data, fewer nested loops, or precomputed numbers.",
        this.at,
      );
    }
  }

  fail(message: string): never {
    throw new GenuiError("eval", message, this.at);
  }

  /**
   * Keeps an error to one part of the view. What is still to come leaves a pending mark instead.
   * An event has no parts: it happens whole or not at all.
   */
  isolate<T>(action: () => T, failed: T): T | Poison {
    const { depth, calls } = this;
    try {
      return action();
    } catch (error) {
      if (this.mode === "event" || !(error instanceof GenuiError) || error.phase === "budget")
        throw error;
      this.depth = depth;
      this.calls = calls;
      this.charge(ERROR_STEPS);
      if (error.pending) return new Poison(true);
      if (!error.silent) this.report(error);
      return failed;
    }
  }

  text(value: unknown): string {
    if (typeof value === "string") return value;
    if (typeof value !== "object" || value === null) return String(value);
    if (!Array.isArray(value))
      return this.fail(`Cannot turn ${describe(value)} into text. Use one of its fields.`);
    return this.join(value, ",");
  }

  join(items: unknown[], separator: string): string {
    return this.deeper(() => {
      let out = "";
      items.forEach((item, index) => {
        this.charge(1);
        out = this.string(
          out + (index > 0 ? separator : "") + (item == null ? "" : this.text(item)),
          0,
        );
      });
      this.charge(out.length / CHARS_PER_STEP);
      return out;
    });
  }

  /** Paths repeat the keys above them, so a long one is cut, and told apart by a hash of it all. */
  shortKey(key: string): string {
    if (key.length <= LIMITS.keyChars) return key;
    this.charge(key.length / CHARS_PER_STEP);
    return `${key.slice(0, LIMITS.keyChars)}…${key.length}-${hash(key)}`;
  }

  string(value: string, cost = value.length / CHARS_PER_STEP): string {
    if (value.length > LIMITS.stringLength) this.tooLong("Text", LIMITS.stringLength, "characters");
    this.charge(cost);
    return value;
  }

  array<T>(items: T[]): T[] {
    if (items.length > LIMITS.arrayLength) this.tooLong("The array", LIMITS.arrayLength, "items");
    this.charge(items.length);
    return items;
  }

  reserve(length: number, kind: "array" | "string"): void {
    const limit = kind === "array" ? LIMITS.arrayLength : LIMITS.stringLength;
    if (length > limit)
      this.tooLong(
        kind === "array" ? "The array" : "Text",
        limit,
        kind === "array" ? "items" : "characters",
      );
    this.charge(kind === "array" ? length : length / CHARS_PER_STEP);
  }

  tooLong(what: string, limit: number, unit: string): never {
    throw new GenuiError(
      "budget",
      `${what} would exceed ${limit} ${unit}. Use less data.`,
      this.at,
    );
  }

  number(value: unknown): number {
    if (value === UNKNOWN) return Number.NaN;
    if (typeof value === "object" && value !== null)
      this.fail(`Expected a number but got ${describe(value)}.`);
    if (typeof value === "string") this.charge(value.length / CHARS_PER_STEP);
    return Number(value);
  }

  key(value: unknown): string {
    if (typeof value === "string") {
      this.charge(value.length / CHARS_PER_STEP);
      return value;
    }
    if (typeof value === "object" && value !== null)
      this.fail(`Cannot use ${describe(value)} as a key.`);
    return String(value);
  }

  iterate(value: unknown): unknown[] {
    if (Array.isArray(value)) return value;
    if (typeof value === "string") {
      this.reserve(value.length, "array");
      return Array.from(value);
    }
    if (value === UNKNOWN) return [UNKNOWN];
    return this.fail(`Expected an array but got ${describe(value)}.`);
  }

  setField(target: Rec, key: string, value: unknown): void {
    if (key === "__proto__") this.fail("__proto__ is not allowed as a key.");
    target[key] = value;
  }

  deeper<T>(action: () => T): T {
    this.depth += 1;
    if (this.depth > LIMITS.evalDepth) {
      throw new GenuiError(
        "budget",
        "Evaluation is nested too deeply. Check for endless recursion.",
        this.at,
      );
    }
    const result = action();
    this.depth -= 1;
    return result;
  }

  get(target: unknown, key: unknown): unknown {
    if (target === UNKNOWN || key === UNKNOWN) return UNKNOWN;
    if (target === undefined || target === null) {
      return this.fail(`Cannot read ${this.key(key)} of ${target}. Use ?. or a fallback value.`);
    }
    if (typeof target === "string" || Array.isArray(target)) {
      if (key === "length") return target.length;
      const name = this.key(key);
      if (/^(?:0|[1-9]\d*)$/.test(name)) return target[Number(name)];
      const methods = typeof target === "string" ? stringMethods : arrayMethods;
      if (methods.has(name)) return this.fail(`Call ${name} directly, as in value.${name}(...).`);
      return this.fail(`${describe(target)} has no ${name}.`);
    }
    const name = this.key(key);
    if (target instanceof Namespace || target instanceof Builtin) {
      if (target.members.has(name)) return target.members.get(name);
      return this.fail(`${target.name}.${name} is not available.`);
    }
    if (isRecord(target)) {
      if (Object.hasOwn(target, name)) return target[name];
      const shape = this.shapes.get(target);
      if (shape === undefined) return undefined;
      return this.fields.has(name) ? UNKNOWN : this.misreadField(target, shape, name);
    }
    return this.fail(`Cannot read ${name} of ${describe(target)}.`);
  }

  misreadField(target: Rec, shape: string, name: string): unknown {
    if (this.misreads === "ignore") return undefined;
    const problem = `${shape} has no ${name}.`;
    if (!this.misread.has(problem)) {
      this.misread.add(problem);
      this.charge(ERROR_STEPS);
      const available = Object.keys(target).join(", ");
      this.report(new GenuiError("eval", `${problem} Available: ${available}.`, this.at));
    }
    return UNKNOWN;
  }

  set(target: unknown, key: unknown, value: unknown): void {
    if (target === UNKNOWN || key === UNKNOWN) return;
    this.writable(target);
    const name = this.key(key);
    if (Array.isArray(target)) {
      const index = Number(name);
      if (!Number.isInteger(index) || index < 0 || index > target.length)
        this.fail(`Array index ${name} is out of range.`);
      if (index === target.length) this.reserve(index + 1, "array");
      target[index] = value;
    } else if (isRecord(target)) this.setField(target, name, value);
    else this.fail(`Cannot set ${name} on ${describe(target)}.`);
  }

  writable(target: unknown): void {
    if (typeof target === "object" && target !== null && Object.isFrozen(target)) {
      this.fail("State and ticket data are read-only. Copy first: [...items] or { ...record }.");
    }
  }

  call(fn: unknown, args: unknown[]): unknown {
    if (fn === UNKNOWN) return UNKNOWN;
    if (fn instanceof Builtin) {
      this.charge(1);
      return fn.run(this, args);
    }
    if (!(fn instanceof Closure)) return this.fail(`Expected a function but got ${describe(fn)}.`);
    this.calls += 1;
    if (this.calls > LIMITS.callDepth) {
      throw new GenuiError(
        "budget",
        `Functions are nested more than ${LIMITS.callDepth} calls deep. Check for endless recursion.`,
        this.at,
      );
    }
    const env = new Env(fn.env);
    const { node } = fn;
    if (node.type === "FunctionExpression" && node.id) env.declare(node.id.name, fn);
    node.params.forEach((param: AstNode, index: number) => {
      this.bind(
        param.type === "RestElement" ? param.argument : param,
        param.type === "RestElement" ? this.array(args.slice(index)) : args[index],
        env,
        true,
      );
    });
    let result: unknown;
    if (node.body.type === "BlockStatement") {
      const completion = this.block(node.body.body, new Env(env));
      const value = completion?.returned?.value;
      result =
        completion?.returned && completion.jump !== "return"
          ? this.either(undefined, value)
          : value;
    } else result = this.eval(node.body, env);
    this.calls -= 1;
    return result;
  }

  bind(pattern: AstNode, value: unknown, env: Env, mutable: boolean): void {
    this.charge(1);
    if (pattern.type === "Identifier") {
      env.declare(pattern.name, value, mutable);
      return;
    }
    this.at = pattern.start;
    if (pattern.type === "AssignmentPattern") {
      this.bind(
        pattern.left,
        value === undefined ? this.eval(pattern.right, env) : value,
        env,
        mutable,
      );
      return;
    }
    if (value === undefined || value === null)
      this.fail(`Cannot destructure ${value}. Pass a value or add a default.`);
    if (pattern.type === "ArrayPattern") {
      this.charge(pattern.elements.length / 8);
      const items = value === UNKNOWN ? [] : this.iterate(value);
      pattern.elements.forEach((element: AstNode | null, index: number) => {
        if (element?.type === "RestElement")
          this.bind(
            element.argument,
            value === UNKNOWN ? UNKNOWN : this.array(items.slice(index)),
            env,
            mutable,
          );
        else if (element)
          this.bind(element, value === UNKNOWN ? UNKNOWN : items[index], env, mutable);
      });
      return;
    }
    const used = new Set<string>();
    for (const property of pattern.properties) {
      if (property.type === "RestElement") {
        const rest = record();
        if (isRecord(value)) {
          for (const key of this.array(Object.keys(value)))
            if (!used.has(key)) rest[key] = value[key];
        }
        this.bind(property.argument, value === UNKNOWN ? UNKNOWN : rest, env, mutable);
        continue;
      }
      const key = this.propertyKey(property, env);
      if (key !== UNKNOWN) used.add(key as string);
      this.bind(property.value, this.get(value, key), env, mutable);
    }
  }

  propertyKey(property: AstNode, env: Env): unknown {
    if (property.computed) {
      const key = this.eval(property.key, env);
      return key === UNKNOWN ? key : this.key(key);
    }
    return property.key.type === "Identifier" ? property.key.name : String(property.key.value);
  }

  block(body: AstNode[], env: Env): Completion {
    this.charge(body.length / 8);
    for (const node of body) {
      if (node.type !== "FunctionDeclaration") continue;
      this.charge(1);
      env.declare(node.id.name, new Closure(node, env));
    }
    let done: Completion;
    for (const node of body) {
      const next = this.statement(node, env);
      done = this.merge(done, next, next?.jump);
      if (done?.jump) break;
    }
    return done;
  }

  /** Goes on with the later value; the earlier is still looked at. */
  merge(first: Completion, second: Completion, jump: Jump | undefined): Completion {
    if (!first?.returned) return second && { ...second, jump };
    if (!second?.returned) return { ...first, jump };
    return { jump, returned: { value: this.either(second.returned.value, first.returned.value) } };
  }

  *iterations(node: AstNode, env: Env): Generator<Env> {
    if (node.type === "ForOfStatement") {
      for (const item of this.iterate(this.eval(node.right, env))) {
        this.charge(1);
        const scope = new Env(env);
        this.bind(node.left.declarations[0].id, item, scope, node.left.kind === "let");
        yield scope;
      }
      return;
    }
    const name = node.init.declarations[0].id.name;
    let scope = new Env(env);
    this.statement(node.init, scope);
    for (let count = 0; ; count++) {
      this.charge(1);
      const test = this.eval(node.test, scope);
      if (!test) return;
      if (test === UNKNOWN) {
        scope.declare(name, UNKNOWN, true);
        yield scope;
        return;
      }
      if (count >= LIMITS.arrayLength)
        this.fail(`Use at most ${LIMITS.arrayLength} iterations in a counted loop.`);
      yield scope;
      // A closure from the body must keep the value before the update.
      const value = scope.find(name)?.value;
      scope = new Env(env);
      scope.declare(name, value, true);
      this.eval(node.update, scope);
    }
  }

  statement(node: AstNode, env: Env): Completion {
    this.charge(1);
    this.at = node.start;
    switch (node.type) {
      case "ExpressionStatement":
        this.eval(node.expression, env);
        return undefined;
      case "VariableDeclaration":
        for (const { id, init } of node.declarations) {
          this.bind(id, init ? this.eval(init, env) : undefined, env, node.kind === "let");
        }
        return undefined;
      case "ReturnStatement":
        return {
          jump: "return",
          returned: { value: node.argument ? this.eval(node.argument, env) : undefined },
        };
      case "BlockStatement":
        return this.deeper(() => this.block(node.body, new Env(env)));
      case "IfStatement": {
        const test = this.eval(node.test, env);
        if (test === UNKNOWN) {
          const first = this.statement(node.consequent, env);
          const second = node.alternate ? this.statement(node.alternate, env) : undefined;
          return this.merge(first, second, mildest(first?.jump, second?.jump));
        }
        if (test) return this.deeper(() => this.statement(node.consequent, env));
        return node.alternate ? this.deeper(() => this.statement(node.alternate, env)) : undefined;
      }
      case "ForStatement":
      case "ForOfStatement": {
        let done: Completion;
        for (const scope of this.iterations(node, env)) {
          const next = this.deeper(() => this.statement(node.body, scope));
          done = this.merge(done, next, next?.jump);
          if (done?.jump === "return") return done;
          if (done?.jump === "break") break;
        }
        return done && { ...done, jump: undefined };
      }
      case "BreakStatement":
        return { jump: "break" };
      case "ContinueStatement":
        return { jump: "continue" };
      default:
        return undefined;
    }
  }

  eval(node: AstNode, env: Env): unknown {
    this.steps -= 1;
    this.depth += 1;
    if (this.steps < 0) this.charge(0);
    if (this.depth > LIMITS.evalDepth) {
      throw new GenuiError(
        "budget",
        "Evaluation is nested too deeply. Check for endless recursion.",
        node.start,
      );
    }
    const value = this.dispatch(node, env);
    this.depth -= 1;
    return value;
  }

  dispatch(node: AstNode, env: Env): unknown {
    switch (node.type) {
      case "Literal":
        return node.value;
      case "Identifier":
        return this.lookup(node, env);
      case "MemberExpression": {
        const target = this.eval(node.object, env);
        if (target == null && node.optional) throw SHORT_CIRCUIT;
        const key = node.computed ? this.eval(node.property, env) : node.property.name;
        this.at = node.start;
        return this.get(target, key);
      }
      case "ChainExpression": {
        const { depth, calls } = this;
        try {
          return this.eval(node.expression, env);
        } catch (error) {
          if (error !== SHORT_CIRCUIT) throw error;
          this.depth = depth;
          this.calls = calls;
          return undefined;
        }
      }
      case "CallExpression":
        return this.callExpression(node, env);
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        // A handler that would stop halfway must not be offered at all.
        if (within(this.uses.dead, node.start, node.end)) throw missing(false, node.start);
        if (within(this.uses.late, node.start, node.end)) throw missing(true, node.start);
        return new Closure(node, env);
      case "ConditionalExpression": {
        const test = this.eval(node.test, env);
        if (test !== UNKNOWN) return this.eval(test ? node.consequent : node.alternate, env);
        const first = this.eval(node.consequent, env);
        return this.either(first, this.eval(node.alternate, env));
      }
      case "LogicalExpression":
        return this.logical(node.operator, this.eval(node.left, env), () =>
          this.eval(node.right, env),
        );
      case "BinaryExpression": {
        const left = this.eval(node.left, env);
        const right = this.eval(node.right, env);
        this.at = node.start;
        return this.binary(node.operator, left, right);
      }
      case "UnaryExpression":
        return this.unary(node, env);
      case "TemplateLiteral":
        return this.template(node, env);
      case "ArrayExpression":
        return this.array(this.list(node.elements, env));
      case "ObjectExpression":
        return this.object(node, env);
      case "AssignmentExpression":
        return this.assign(node, env);
      case "UpdateExpression": {
        const step = node.operator === "++" ? 1 : -1;
        let before: unknown;
        const after = this.modify(node.argument, env, (current) => {
          before = current === UNKNOWN ? current : this.number(current);
          return before === UNKNOWN ? before : (before as number) + step;
        });
        return node.prefix ? after : before;
      }
      case "JSXElement":
      case "JSXFragment":
        return this.element(node, env);
      case "JSXExpressionContainer":
        return node.expression.type === "JSXEmptyExpression"
          ? undefined
          : this.eval(node.expression, env);
      case "JSXText":
        return node.text;
      default:
        return this.fail(`${node.type} is not supported.`);
    }
  }

  lookup(node: AstNode, env: Env): unknown {
    const binding = env.find(node.name);
    if (binding) {
      if (!(binding.value instanceof Poison)) return binding.value;
      this.at = node.start;
      if (this.mode === "event")
        this.fail(`${node.name} has no value because of another problem in the block.`);
      throw missing(binding.value.pending, node.start);
    }
    if (globals.has(node.name)) return globals.get(node.name);
    this.at = node.start;
    return this.fail(
      isBuiltinName(node.name)
        ? `${node.name} cannot be used here.`
        : `${node.name} is used before it is declared. Move its declaration up.`,
    );
  }

  either(first: unknown, second: unknown): unknown {
    if (first === second) return first;
    const empty = Array.isArray(first) && first.length === 0;
    if (first === UNKNOWN || first == null || typeof first === "boolean" || empty)
      return second instanceof Element || Array.isArray(second) ? second : UNKNOWN;
    if (first instanceof Element || Array.isArray(first)) {
      this.speculative.push(second);
      return first;
    }
    if (second instanceof Element || Array.isArray(second)) return second;
    return this.blend(first, second);
  }

  /** Two records of one shape are still of that shape, whichever it is. */
  blend(first: unknown, second: unknown): unknown {
    if (!isRecord(first) || !isRecord(second)) return UNKNOWN;
    const shape = this.shapes.get(first);
    if (shape === undefined || shape !== this.shapes.get(second)) return UNKNOWN;
    const out = record();
    for (const key of this.array(Object.keys(first)))
      out[key] = this.either(first[key], second[key]);
    this.shapes.set(out, shape);
    this.blends.add(out);
    return Object.freeze(out);
  }

  logical(operator: string, left: unknown, right: () => unknown): unknown {
    if (left === UNKNOWN) return this.either(UNKNOWN, right());
    if (operator === "&&") return left ? right() : left;
    if (operator === "||") return left ? left : right();
    return left ?? right();
  }

  unary(node: AstNode, env: Env): unknown {
    const value = this.eval(node.argument, env);
    if (value === UNKNOWN) return UNKNOWN;
    this.at = node.start;
    if (node.operator === "!") return !value;
    if (node.operator === "typeof") return isCallable(value) ? "function" : typeof value;
    const number = this.number(value);
    if (node.operator === "-") return -number;
    return node.operator === "+" ? number : ~number;
  }

  binary(operator: string, left: unknown, right: unknown): unknown {
    if (this.isVague(left) || this.isVague(right)) return UNKNOWN;
    switch (operator) {
      case "===":
        return this.identical(left, right);
      case "!==":
        return !this.identical(left, right);
      case "==":
        return this.looseEquals(left, right);
      case "!=":
        return !this.looseEquals(left, right);
      case "+": {
        const textual = (value: unknown) =>
          typeof value === "string" || (typeof value === "object" && value !== null);
        return textual(left) || textual(right)
          ? this.string(this.text(left) + this.text(right))
          : Number(left) + Number(right);
      }
    }
    if (typeof left === "string" && typeof right === "string" && /^[<>]=?$/.test(operator)) {
      this.charge(Math.min(left.length, right.length) / CHARS_PER_STEP);
      if (operator === "<") return left < right;
      if (operator === ">") return left > right;
      return operator === "<=" ? left <= right : left >= right;
    }
    return arithmetic(operator, this.number(left), this.number(right));
  }

  /** Whether it can't be told if this is the same as another value. */
  isVague(value: unknown): boolean {
    return value === UNKNOWN || this.blends.has(value as object);
  }

  identical(left: unknown, right: unknown): boolean {
    this.chargeEquality(left, right);
    return left === right;
  }

  chargeEquality(left: unknown, right: unknown): void {
    if (typeof left === "string" && typeof right === "string" && left.length === right.length)
      this.charge(left.length / CHARS_PER_STEP);
  }

  looseEquals(left: unknown, right: unknown): boolean {
    if (left == null || right == null) return left == null && right == null;
    if (typeof left === "object" || typeof right === "object" || typeof left === typeof right)
      return this.identical(left, right);
    return this.number(left) === this.number(right);
  }

  template(node: AstNode, env: Env): unknown {
    let out = node.quasis[0].value.cooked;
    let unknown = false;
    node.expressions.forEach((expression: AstNode, index: number) => {
      const value = this.eval(expression, env);
      this.at = expression.start;
      if (value === UNKNOWN) unknown = true;
      else out = this.string(out + this.text(value) + node.quasis[index + 1].value.cooked);
    });
    return unknown ? UNKNOWN : out;
  }

  list(nodes: AstNode[], env: Env): unknown[] {
    const items: unknown[] = [];
    for (const node of nodes) {
      if (node.type !== "SpreadElement") {
        items.push(this.eval(node, env));
        continue;
      }
      const spread = this.eval(node.argument, env);
      this.at = node.start;
      const values = this.iterate(spread);
      this.reserve(items.length + values.length, "array");
      for (const value of values) items.push(value);
    }
    return items;
  }

  object(node: AstNode, env: Env): unknown {
    const out = record();
    let unknown = false;
    for (const property of node.properties) {
      if (property.type === "SpreadElement") {
        const value = this.eval(property.argument, env);
        this.at = property.start;
        if (value === UNKNOWN) unknown = true;
        else this.copy(out, value);
        continue;
      }
      const key = this.propertyKey(property, env);
      const value = this.eval(property.value, env);
      this.at = property.start;
      if (key === UNKNOWN) unknown = true;
      else this.setField(out, key as string, value);
    }
    return unknown ? UNKNOWN : out;
  }

  copy(target: Rec, value: unknown): void {
    if (value === null || (typeof value !== "object" && typeof value !== "string")) return;
    if (!isRecord(value)) this.fail(`Cannot spread ${describe(value)} into a record.`);
    for (const key of this.array(Object.keys(value))) this.setField(target, key, value[key]);
  }

  modify(target: AstNode, env: Env, change: (current: unknown) => unknown): unknown {
    if (target.type === "Identifier") {
      const binding = env.find(target.name);
      if (!binding?.mutable) {
        this.at = target.start;
        return this.fail(
          `${target.name} cannot be reassigned. Declare it with let inside the function.`,
        );
      }
      binding.value = change(binding.value);
      return binding.value;
    }
    const object = this.eval(target.object, env);
    const key = target.computed ? this.eval(target.property, env) : target.property.name;
    this.at = target.start;
    const value = change(this.get(object, key));
    this.at = target.start;
    this.set(object, key, value);
    return value;
  }

  assign(node: AstNode, env: Env): unknown {
    const { operator, left, right } = node;
    if (left.type === "MemberExpression" && operator === "=") {
      const object = this.eval(left.object, env);
      const key = left.computed ? this.eval(left.property, env) : left.property.name;
      const value = this.eval(right, env);
      this.at = left.start;
      this.set(object, key, value);
      return value;
    }
    return this.modify(left, env, (current) => {
      if (operator === "=") return this.eval(right, env);
      const binary = operator.slice(0, -1);
      if (binary === "&&" || binary === "||" || binary === "??") {
        return this.logical(binary, current, () => this.eval(right, env));
      }
      const value = this.eval(right, env);
      this.at = node.start;
      return this.binary(binary, current, value);
    });
  }

  callExpression(node: AstNode, env: Env): unknown {
    const { callee } = node;
    if (callee.type !== "MemberExpression") {
      const fn = this.eval(callee, env);
      if (fn == null && node.optional) throw SHORT_CIRCUIT;
      const args = this.list(node.arguments, env);
      this.at = node.start;
      if (!isCallable(fn) && fn !== UNKNOWN)
        this.fail(`${this.snippet(callee)} is ${describe(fn)}, not a function.`);
      return this.call(fn, args);
    }
    const target = this.eval(callee.object, env);
    if (target == null && callee.optional) throw SHORT_CIRCUIT;
    const key = callee.computed ? this.eval(callee.property, env) : callee.property.name;
    const args = this.list(node.arguments, env);
    this.at = node.start;
    return this.method(target, key, args, node);
  }

  method(target: unknown, key: unknown, args: unknown[], node: AstNode): unknown {
    if (target === UNKNOWN || key === UNKNOWN) {
      for (const arg of args)
        if (arg instanceof Closure)
          this.speculative.push(
            this.call(
              arg,
              arg.node.params.map(() => UNKNOWN),
            ),
          );
      return UNKNOWN;
    }
    if (target == null)
      this.fail(
        `Cannot call ${this.key(key)} on ${target} (${this.snippet(node.callee.object)}). Use ?. or a fallback value.`,
      );
    const name = this.key(key);
    if (typeof target === "object" && !Array.isArray(target)) {
      const fn = this.get(target, name);
      if (fn == null && node.optional) throw SHORT_CIRCUIT;
      if (!isCallable(fn) && fn !== UNKNOWN) this.fail(`${name} is not a function on this record.`);
      return this.call(fn, args);
    }
    this.charge(2);
    if (Array.isArray(target)) {
      const method = arrayMethods.get(name);
      if (method) return method(this, target, args);
    } else {
      if (args.includes(UNKNOWN)) return UNKNOWN;
      if (typeof target === "string") {
        const method = stringMethods.get(name);
        if (method) return method(this, target, args);
      } else if (typeof target === "number") {
        const method = numberMethods.get(name);
        if (method) return method(this, target, args);
      } else if (name === "toString") return String(target);
    }
    return this.fail(`${name} is not available on ${describe(target)}.`);
  }

  snippet(node: AstNode): string {
    const text = this.source
      .slice(node.start, Math.min(node.end, node.start + 200))
      .replace(/\s+/g, " ");
    return text.length > 40 ? `${text.slice(0, 40)}...` : text;
  }

  element(node: AstNode, env: Env): unknown {
    this.elements += 1;
    this.charge(4);
    if (this.elements > LIMITS.elements) {
      throw new GenuiError(
        "budget",
        `The view has more than ${LIMITS.elements} elements. Show fewer rows.`,
        node.start,
      );
    }
    const opening = node.openingElement;
    const children = node.children.map((child: AstNode) =>
      child.type === "JSXText"
        ? child.text
        : this.isolate(() => this.eval(child, env), failedElement(child.start)),
    );
    if (!opening) return new Element(FRAGMENT, record(), children, node.start);

    const props = record();
    let open = false;
    for (const attribute of opening.attributes) {
      if (attribute.type === "JSXSpreadAttribute") {
        const lost = this.isolate(() => {
          const value = this.eval(attribute.argument, env);
          this.at = attribute.start;
          if (value === UNKNOWN) open = true;
          else this.copy(props, value);
          return undefined;
        }, FAILED);
        if (lost) return lost.pending ? lost : failedElement(node.start);
        continue;
      }
      const value = this.isolate(
        () => (attribute.value ? this.eval(attribute.value, env) : true),
        FAILED,
      );
      this.at = attribute.start;
      this.setField(props, attribute.name.name, value);
    }
    if (props.key instanceof Poison && props.key.pending) return props.key;
    const key =
      props.key == null || typeof props.key === "object"
        ? undefined
        : this.shortKey(String(props.key === UNKNOWN ? "?" : props.key));
    delete props.key;
    const name = jsxName(opening.name);
    if (name === "Fragment" || name === "React.Fragment")
      return new Element(FRAGMENT, record(), children, node.start, key);

    const component = opening.name.type === "JSXIdentifier" ? env.find(name)?.value : undefined;
    if (component instanceof Poison && component.declared)
      return this.isolate(() => this.lookup(opening.name, env), failedElement(node.start));
    if (!(component instanceof Closure)) {
      if (children.length === 0 && props.children !== undefined) children.push(props.children);
      delete props.children;
      return new Element(name, props, children, node.start, key, open);
    }
    const lost = Object.values(props).filter((value) => value instanceof Poison);
    if (lost.some(({ pending }) => !pending)) return failedElement(node.start);
    if (lost[0]) return lost[0];
    if (children.length > 0) props.children = children.length === 1 ? children[0] : children;
    const result = this.isolate(() => {
      this.at = node.start;
      return this.call(component, [open ? UNKNOWN : props]);
    }, failedElement(node.start));
    return new Element(FRAGMENT, record(), [result], node.start, key);
  }
}

export const failedElement = (offset: number) => new Element(FAILED_TAG, record(), [], offset);

const JUMPS = [undefined, "continue", "break", "return"] as const;
/** Of two ways to go on, the one that leaves less out: it may set what the program reads later. */
const mildest = (first: Jump | undefined, second: Jump | undefined) =>
  JUMPS.find((jump) => jump === first || jump === second);

const FAILED = new Poison(false);
const SHORT_CIRCUIT = new GenuiError("eval", "", undefined, { silent: true });
const missing = (pending: boolean, offset: number) =>
  new GenuiError("eval", "", offset, { silent: true, pending });

function arithmetic(operator: string, left: number, right: number): unknown {
  switch (operator) {
    case "-":
      return left - right;
    case "*":
      return left * right;
    case "/":
      return left / right;
    case "%":
      return left % right;
    case "**":
      return left ** right;
    case "<":
      return left < right;
    case "<=":
      return left <= right;
    case ">":
      return left > right;
    case ">=":
      return left >= right;
    case "&":
      return left & right;
    case "|":
      return left | right;
    case "^":
      return left ^ right;
    case "<<":
      return left << right;
    case ">>":
      return left >> right;
    default:
      return left >>> right;
  }
}
