import { GenuiError } from "./errors.ts";
import { LIMITS } from "./limits.ts";
import { type AstNode, jsxName } from "./parser.ts";

export interface StateDeclaration {
  kind: "state";
  name: string;
  setter: string | undefined;
  init: AstNode | undefined;
  revision: string;
  offset: number;
}

export type Statement =
  | StateDeclaration
  | { kind: "const"; pattern: AstNode; init: AstNode; offset: number }
  | { kind: "function"; name: string; node: AstNode; offset: number };

export interface Reference {
  name: string;
  offset: number;
  use: "read" | "write" | "tag";
}

/** Stands where a view item was that can't be run. */
export const FAILED_ITEM = "FailedItem";

export interface CheckedItem {
  statements: Statement[];
  view: AstNode | undefined;
  /** `fn` tells the names that are sure to be functions, and so components. */
  declared: { name: string; offset: number; fn: boolean }[];
  free: Reference[];
  /** Tags named like something in their own scope that needn't be a function. */
  tags: string[];
  /** The names of the fields its records are written with. */
  fields: string[];
  errors: GenuiError[];
}

const HINTS: Record<string, string> = {
  ClassDeclaration: "Classes are not supported. Use functions and plain records.",
  ClassExpression: "Classes are not supported. Use functions and plain records.",
  WhileStatement: "while is not supported. Use for...of or an array method.",
  DoWhileStatement: "do...while is not supported. Use for...of or an array method.",
  ForStatement:
    "Use a counted loop such as for (let i = 0; i < n; i++) inside a function, or use for...of.",
  ForInStatement:
    "for...in is not supported. Use for (const key of Object.keys(record)) inside a function.",
  ForOfStatement:
    "for...of is only allowed inside a function. To display items, use {items.map(item => <Text>{item}</Text>)}.",
  IfStatement:
    "if is only allowed inside a function. Use {condition && <Text>...</Text>} to show content conditionally.",
  SwitchStatement: "switch is not supported. Use if/else or a lookup record.",
  TryStatement: "try is not supported. Check the value with if or ?. instead.",
  ThrowStatement: "throw is not supported. Return a fallback value.",
  ImportDeclaration:
    "Imports are not supported. Components and useState are built in; delete the import.",
  ImportExpression: "Imports are not supported. Components are built in.",
  ExportNamedDeclaration:
    "Exports are not supported. Delete export and write the JSX at the top level.",
  ExportDefaultDeclaration: "Exports are not supported. Write the JSX at the top level.",
  ReturnStatement: "return is only allowed inside a function. Write the JSX at the top level.",
  ThisExpression: "this is not supported. Pass values as parameters.",
  Super: "super is not supported.",
  AwaitExpression: "await is not supported. All data must be in the block.",
  YieldExpression: "Generators are not supported. Build an array.",
  SequenceExpression: "The comma operator is not supported. Use separate statements.",
  TaggedTemplateExpression: "Tagged templates are not supported. Use a plain template string.",
  JSXSpreadChild: "Spread children are not supported. Write {items}.",
  LabeledStatement: "Labels are not supported.",
};

const DATE_HELP =
  'Write dates as text such as "2027-01-06". Use addDays, daysBetween or formatDate. Convert an instant with inTimeZone("2027-01-06T12:00Z", "Europe/Paris").';

const CONSTRUCTORS: Record<string, string> = {
  Set: "new Set is not supported. For unique values use items.filter((x, i, all) => all.indexOf(x) === i).",
  Map: "new Map is not supported. Use a plain record.",
  Date: `new Date is not supported. ${DATE_HELP}`,
  Array: "new Array is not supported. Use Array.from({ length: n }, (_, i) => ...).",
};

const NAME_HINTS: Record<string, string> = {
  Date: DATE_HELP,
  console: "Remove logging.",
  React: "useState and components are available without React.",
  useMemo: "Write a plain const; it is recomputed when state changes.",
  useCallback: "Write a plain function.",
  useEffect: "Derive values with const; there are no effects.",
  useRef: "Use useState at the top level.",
  setTimeout: "Timers are not available.",
  setInterval: "Use <Steps interval={750} ... /> for playback.",
  fetch: "Network access is not available. Put the data in the block.",
  window: "Browser objects are not available.",
  document: "Browser objects are not available.",
  Intl: "Use value.toLocaleString(locale, options).",
  RegExp: "Use string methods such as includes or split.",
};

const BUILTIN_NAMES = new Set(
  "undefined NaN Infinity Math Object Number String Boolean Array JSON parseInt parseFloat isNaN isFinite addDays addHours addMinutes daysBetween formatDate formatTime inTimeZone formatDuration eevee useTicket useState".split(
    " ",
  ),
);
const RESERVED = new Set(["eevee", "useTicket", "useState"]);
const VIEW_EXPRESSIONS = new Set([
  "JSXElement",
  "JSXFragment",
  "ConditionalExpression",
  "LogicalExpression",
]);
const UNARY = new Set(["!", "-", "+", "~", "typeof"]);

export function unknownName(name: string): string {
  const hint = NAME_HINTS[name];
  return hint && Object.hasOwn(NAME_HINTS, name)
    ? `${name} is not available. ${hint}`
    : `${name} is not defined. Declare it with const at the top level.`;
}

export function patternNames(
  pattern: AstNode | null,
  out: { name: string; offset: number }[] = [],
) {
  if (!pattern) return out;
  if (pattern.type === "Identifier") out.push({ name: pattern.name, offset: pattern.start });
  else if (pattern.type === "AssignmentPattern") patternNames(pattern.left, out);
  else if (pattern.type === "RestElement") patternNames(pattern.argument, out);
  else if (pattern.type === "ArrayPattern")
    for (const item of pattern.elements) patternNames(item, out);
  else if (pattern.type === "ObjectPattern") {
    for (const property of pattern.properties) {
      patternNames(property.type === "RestElement" ? property : property.value, out);
    }
  }
  return out;
}

const isFunction = (node: AstNode | null | undefined) =>
  node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";

/** Whether a field's value is only read from a field of the same name, with or without a default. */
function copiesField(value: AstNode, name: string): boolean {
  if (value.type === "ChainExpression") return copiesField(value.expression, name);
  if (value.type === "LogicalExpression")
    return value.operator !== "&&" && copiesField(value.left, name);
  if (value.type !== "MemberExpression") return false;
  return name === (value.computed ? value.property.value : value.property.name);
}

type Local = { functionFrom?: number };

function countedLoop({ init, test, update }: AstNode): boolean {
  if (init?.type !== "VariableDeclaration" || init.kind !== "let" || init.declarations.length !== 1)
    return false;
  const [counter] = init.declarations;
  if (counter.id.type !== "Identifier" || !counter.init) return false;
  const isCounter = (node: AstNode) => node.type === "Identifier" && node.name === counter.id.name;
  if (test?.type !== "BinaryExpression" || !isCounter(test.left)) return false;
  const up = test.operator === "<" || test.operator === "<=";
  if (!up && test.operator !== ">" && test.operator !== ">=") return false;
  if (update?.type === "UpdateExpression")
    return isCounter(update.argument) && update.operator === (up ? "++" : "--");
  return (
    update?.type === "AssignmentExpression" &&
    isCounter(update.left) &&
    update.operator === (up ? "+=" : "-=") &&
    update.right.type === "Literal" &&
    Number.isSafeInteger(update.right.value) &&
    update.right.value > 0
  );
}

class Scope {
  readonly names = new Map<string, Local>();
  readonly parent: Scope | undefined;
  constructor(parent?: Scope) {
    this.parent = parent;
  }
  find(name: string): Local | undefined {
    return this.names.get(name) ?? this.parent?.find(name);
  }
  has(name: string): boolean {
    return this.find(name) !== undefined;
  }
  declare(pattern: AstNode, fn = false, from = 0): void {
    for (const { name } of patternNames(pattern))
      this.names.set(name, {
        functionFrom: fn && pattern.type === "Identifier" ? from : undefined,
      });
  }
}

class Checker {
  readonly source: string;
  readonly item: CheckedItem = {
    statements: [],
    view: undefined,
    declared: [],
    free: [],
    tags: [],
    fields: [],
    errors: [],
  };
  /** Judged at the end, as an assignment may come after them. */
  readonly tags: { name: string; local: Local; offset: number }[] = [];
  depth = 0;

  constructor(source: string) {
    this.source = source;
  }

  fail(node: AstNode, message: string, phase: "unsupported" | "state" = "unsupported"): void {
    this.item.errors.push(new GenuiError(phase, message, node.start));
  }

  unsupported(node: AstNode): void {
    this.fail(
      node,
      HINTS[node.type] ??
        `${node.type} is not supported. Use const, functions, if/else, for...of and expressions.`,
    );
  }

  nested(node: AstNode, visit: () => void): void {
    this.depth += 1;
    if (this.depth > LIMITS.syntaxDepth * 2) {
      throw new GenuiError(
        "budget",
        "This expression is nested too deeply. Split it into smaller constants.",
        node.start,
      );
    }
    visit();
    this.depth -= 1;
  }

  top(node: AstNode): void {
    const scope = new Scope();
    if (node.type.startsWith("JSX")) {
      this.item.view = node;
      this.expression(node, scope);
    } else if (node.type === "ExpressionStatement") {
      const inner = node.expression;
      this.expression(inner, scope);
      if (VIEW_EXPRESSIONS.has(inner.type)) {
        this.item.view = inner;
      } else {
        this.fail(
          node,
          "Only const and function declarations and JSX are allowed at the top level. Derive values with const whenever state changes.",
        );
      }
    } else if (node.type === "FunctionDeclaration") {
      this.declareTop(node.id, true);
      this.fn(node, scope);
      this.item.statements.push({ kind: "function", name: node.id.name, node, offset: node.start });
    } else if (node.type === "VariableDeclaration") {
      if (node.kind !== "const") {
        this.fail(
          node,
          `Top-level ${node.kind} is not supported. Use const for derived values, let inside a function, or const [value, setValue] = useState(initial) for interactive state.`,
        );
      }
      for (const declarator of node.declarations) this.topDeclarator(declarator, scope);
    } else if (node.type !== "EmptyStatement") {
      this.unsupported(node);
    }
  }

  field(name: string, value?: AstNode): void {
    if (!value || !copiesField(value, name)) this.item.fields.push(name);
  }

  declareTop(pattern: AstNode, fn: boolean): void {
    for (const entry of patternNames(pattern)) {
      if (RESERVED.has(entry.name))
        this.fail(pattern, `${entry.name} is built in. Choose another name.`);
      this.item.declared.push({ ...entry, fn });
    }
  }

  topDeclarator(declarator: AstNode, scope: Scope): void {
    const { id, init } = declarator;
    this.declareTop(id, isFunction(init));
    if (init?.type === "CallExpression" && init.callee.name === "useState") {
      const [value, setter] = id.type === "ArrayPattern" ? id.elements : [];
      const valid =
        id.type === "ArrayPattern" &&
        id.elements.length <= 2 &&
        value?.type === "Identifier" &&
        (!setter || setter.type === "Identifier") &&
        init.arguments.length <= 1;
      if (!valid) {
        this.fail(
          declarator,
          "Write state as const [value, setValue] = useState(initial).",
          "state",
        );
        return;
      }
      const initial = init.arguments[0];
      if (initial) this.expression(initial, scope);
      this.item.statements.push({
        kind: "state",
        name: value.name,
        setter: setter?.name,
        init: initial,
        revision: initial ? this.source.slice(initial.start, initial.end) : "",
        offset: declarator.start,
      });
      return;
    }
    if (!init) {
      this.fail(declarator, "const needs a value.");
      return;
    }
    this.pattern(id, scope);
    this.expression(init, scope);
    this.item.statements.push({ kind: "const", pattern: id, init, offset: declarator.start });
  }

  pattern(node: AstNode | null, scope: Scope): void {
    if (!node) return;
    if (node.type === "AssignmentPattern") {
      this.pattern(node.left, scope);
      this.expression(node.right, scope);
    } else if (node.type === "RestElement") this.pattern(node.argument, scope);
    else if (node.type === "ArrayPattern")
      for (const item of node.elements) this.pattern(item, scope);
    else if (node.type === "ObjectPattern") {
      for (const property of node.properties) {
        if (property.type === "RestElement") this.pattern(property, scope);
        else {
          if (property.computed) this.expression(property.key, scope);
          this.pattern(property.value, scope);
        }
      }
    } else if (node.type !== "Identifier") this.unsupported(node);
  }

  fn(node: AstNode, outer: Scope): void {
    if (node.async) this.fail(node, "async is not supported. All data must be in the block.");
    if (node.generator) this.fail(node, "Generators are not supported. Build an array.");
    const scope = new Scope(outer);
    if (node.type === "FunctionExpression" && node.id) scope.declare(node.id, true);
    for (const param of node.params) scope.declare(param);
    for (const param of node.params) this.pattern(param, scope);
    if (node.body.type === "BlockStatement") this.block(node.body.body, new Scope(scope));
    else this.expression(node.body, scope);
  }

  block(body: AstNode[], scope: Scope): void {
    for (const statement of body) {
      if (statement.type === "FunctionDeclaration") scope.declare(statement.id, true);
      if (statement.type === "VariableDeclaration") {
        for (const { id, init } of statement.declarations)
          scope.declare(id, isFunction(init), init?.end);
      }
    }
    for (const statement of body) this.statement(statement, scope);
  }

  statement(node: AstNode, scope: Scope): void {
    this.nested(node, () => {
      switch (node.type) {
        case "ExpressionStatement":
          this.expression(node.expression, scope);
          return;
        case "FunctionDeclaration":
          this.fn(node, scope);
          return;
        case "VariableDeclaration":
          if (node.kind === "var") this.fail(node, "var is not supported. Use const or let.");
          for (const { id, init } of node.declarations) {
            this.pattern(id, scope);
            if (init) this.expression(init, scope);
          }
          return;
        case "ReturnStatement":
          if (node.argument) this.expression(node.argument, scope);
          return;
        case "IfStatement":
          this.expression(node.test, scope);
          this.statement(node.consequent, scope);
          if (node.alternate) this.statement(node.alternate, scope);
          return;
        case "BlockStatement":
          this.block(node.body, new Scope(scope));
          return;
        case "ForStatement": {
          if (!countedLoop(node)) return this.unsupported(node);
          const inner = new Scope(scope);
          this.block([node.init], inner);
          this.expression(node.test, inner);
          this.expression(node.update, inner);
          this.statement(node.body, inner);
          return;
        }
        case "ForOfStatement": {
          if (node.await) this.fail(node, "for await is not supported.");
          this.expression(node.right, scope);
          const inner = new Scope(scope);
          if (node.left.type === "VariableDeclaration" && node.left.kind !== "var") {
            this.block([node.left], inner);
          } else this.fail(node.left, "Write for (const item of items).");
          this.statement(node.body, inner);
          return;
        }
        case "BreakStatement":
        case "ContinueStatement":
          if (node.label) this.fail(node, "Labels are not supported.");
          return;
        case "EmptyStatement":
          return;
        default:
          this.unsupported(node);
      }
    });
  }

  reference(node: AstNode, scope: Scope, use: Reference["use"] = "read"): void {
    const { name, start: offset } = node;
    const local = scope.find(name);
    if (!local) this.item.free.push({ name, offset, use });
    else if (use === "write") local.functionFrom = undefined;
    else if (use === "tag") this.tags.push({ name, local, offset });
  }

  expression(node: AstNode, scope: Scope): void {
    this.nested(node, () => this.visit(node, scope));
  }

  visit(node: AstNode, scope: Scope): void {
    switch (node.type) {
      case "Literal":
        if (node.regex)
          this.fail(
            node,
            "Regular expressions are not supported. Use includes, startsWith, split or replaceAll with text.",
          );
        else if (node.bigint) this.fail(node, "BigInt is not supported. Use a number.");
        return;
      case "Identifier":
        this.reference(node, scope);
        return;
      case "TemplateLiteral":
        for (const item of node.expressions) this.expression(item, scope);
        return;
      case "UnaryExpression":
        if (!UNARY.has(node.operator))
          this.fail(
            node,
            `${node.operator} is not supported.${node.operator === "delete" ? " Build a new record with rest: const { key, ...others } = record." : ""}`,
          );
        this.expression(node.argument, scope);
        return;
      case "BinaryExpression":
        if (node.left.type === "PrivateIdentifier") {
          this.unsupported(node);
          return;
        }
        if (node.operator === "in")
          this.fail(node, "in is not supported. Use Object.hasOwn(record, key).");
        if (node.operator === "instanceof")
          this.fail(node, "instanceof is not supported. Use typeof or Array.isArray.");
        this.expression(node.left, scope);
        this.expression(node.right, scope);
        return;
      case "LogicalExpression":
        this.expression(node.left, scope);
        this.expression(node.right, scope);
        return;
      case "ConditionalExpression":
        this.expression(node.test, scope);
        this.expression(node.consequent, scope);
        this.expression(node.alternate, scope);
        return;
      case "ArrayExpression":
        for (const item of node.elements) {
          if (!item) this.fail(node, "Arrays cannot have empty slots.");
          else this.expression(item.type === "SpreadElement" ? item.argument : item, scope);
        }
        return;
      case "ObjectExpression":
        for (const property of node.properties) {
          if (property.type === "SpreadElement") {
            this.expression(property.argument, scope);
            continue;
          }
          if (property.kind !== "init")
            this.fail(property, "Getters and setters are not supported.");
          if (property.computed) this.expression(property.key, scope);
          else this.field(property.key.name ?? String(property.key.value), property.value);
          this.expression(property.value, scope);
        }
        return;
      case "MemberExpression":
        this.member(node, scope);
        return;
      case "ChainExpression":
        this.expression(node.expression, scope);
        return;
      case "CallExpression":
        this.call(node, scope);
        return;
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        this.fn(node, scope);
        return;
      case "AssignmentExpression":
      case "UpdateExpression": {
        const target = node.type === "UpdateExpression" ? node.argument : node.left;
        if (target.type === "Identifier") this.reference(target, scope, "write");
        else if (target.type === "MemberExpression") {
          if (!target.computed && target.property.name)
            this.field(target.property.name, node.right);
          this.member(target, scope);
        } else this.fail(target, "Destructuring assignment is not supported. Use const.");
        if (node.right) this.expression(node.right, scope);
        return;
      }
      case "NewExpression":
        this.fail(
          node,
          (Object.hasOwn(CONSTRUCTORS, node.callee.name ?? "") && CONSTRUCTORS[node.callee.name]) ||
            "new is not supported. Use plain values and functions.",
        );
        return;
      case "JSXElement":
      case "JSXFragment":
        this.element(node, scope);
        return;
      case "JSXExpressionContainer":
        if (node.expression.type !== "JSXEmptyExpression") this.expression(node.expression, scope);
        return;
      case "JSXText":
        node.text ??= cleanText(node.value);
        return;
      default:
        this.unsupported(node);
    }
  }

  member(node: AstNode, scope: Scope): void {
    if (node.object.type === "Super" || node.property.type === "PrivateIdentifier") {
      this.unsupported(node.object);
      return;
    }
    this.expression(node.object, scope);
    if (node.computed) this.expression(node.property, scope);
  }

  call(node: AstNode, scope: Scope): void {
    const { callee } = node;
    if (callee.type === "Super" || callee.type === "Import") {
      this.unsupported(callee);
      return;
    }
    if (callee.name === "useState" && !scope.has("useState")) {
      this.fail(
        node,
        "Move useState to the top level: const [value, setValue] = useState(initial).",
        "state",
      );
    }
    this.expression(callee, scope);
    for (const argument of node.arguments) {
      this.expression(argument.type === "SpreadElement" ? argument.argument : argument, scope);
    }
  }

  element(node: AstNode, scope: Scope): void {
    const opening = node.openingElement;
    if (opening) {
      const name = jsxName(opening.name);
      if (opening.name.type === "JSXIdentifier") this.reference(opening.name, scope, "tag");
      if (name.includes(":"))
        this.fail(opening, `Write <${name.replaceAll(":", ".")}> instead of <${name}>.`);
      for (const attribute of opening.attributes) {
        if (attribute.type === "JSXSpreadAttribute") this.expression(attribute.argument, scope);
        else {
          if (attribute.name.type === "JSXNamespacedName")
            this.fail(attribute, "Namespaced attributes are not supported.");
          if (attribute.value) this.expression(attribute.value, scope);
        }
      }
    }
    for (const child of node.children) this.expression(child, scope);
  }
}

// Whitespace rules follow React's JSX text normalization.
export function cleanText(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/);
  const trimmed = lines.map((line, index) => {
    let text = line.replaceAll("\t", " ");
    if (index > 0) text = text.replace(/^ +/, "");
    if (index < lines.length - 1) text = text.trimEnd();
    return text;
  });
  return trimmed.filter((line) => line !== "").join(" ");
}

export function failedView(node: AstNode): AstNode | undefined {
  const inner = node.type === "ExpressionStatement" ? node.expression : node;
  if (!inner.type.startsWith("JSX") && !VIEW_EXPRESSIONS.has(inner.type)) return undefined;
  return { type: FAILED_ITEM, start: node.start, end: node.end };
}

export function checkItem(source: string, node: AstNode): CheckedItem {
  const checker = new Checker(source);
  try {
    checker.top(node);
    for (const { name, local, offset } of checker.tags)
      if (local.functionFrom === undefined || offset < local.functionFrom)
        checker.item.tags.push(name);
  } catch (error) {
    if (!(error instanceof GenuiError)) throw error;
    checker.item.errors.push(error);
  }
  if (checker.item.errors.length > 0) {
    checker.item.statements = [];
    checker.item.free = [];
    checker.item.tags = [];
    checker.item.view = failedView(node);
  }
  return checker.item;
}

export function isBuiltinName(name: string): boolean {
  return BUILTIN_NAMES.has(name);
}
