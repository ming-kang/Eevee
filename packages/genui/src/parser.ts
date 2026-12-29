import { Parser, tokTypes } from "acorn";
import jsx from "acorn-jsx";
import { GenuiError } from "./errors.ts";
import { LIMITS } from "./limits.ts";

export interface AstNode {
  type: string;
  start: number;
  end: number;
  // biome-ignore lint/suspicious/noExplicitAny: ESTree fields are narrowed by node type in check.ts.
  [field: string]: any;
}

interface OpenElement {
  opening: AstNode;
  children: AstNode[];
  start: number;
}

export type SettledChildren = ReadonlyMap<number, readonly AstNode[]>;

export type ParsedItem =
  | { kind: "node"; node: AstNode; end: number; reach: number }
  | { kind: "open"; node: AstNode | undefined; pending: number; settled?: SettledChildren }
  | { kind: "error"; error: GenuiError; node: AstNode | undefined; pending: number };

class ParseFailure extends GenuiError {
  readonly truncated: boolean;

  constructor(error: GenuiError, truncated: boolean) {
    super(error.phase, error.message, error.offset);
    this.truncated = truncated;
  }
}

// biome-ignore lint/suspicious/noExplicitAny: acorn does not publish types for its plugin surface.
const Base = Parser.extend(jsx()) as unknown as (new (...args: any[]) => any) & { acornJsx: any };
const jsxTokens = Base.acornJsx.tokTypes;

export function jsxName(node: AstNode | null | undefined): string {
  if (!node) return "";
  if (node.type === "JSXMemberExpression")
    return `${jsxName(node.object)}.${jsxName(node.property)}`;
  if (node.type === "JSXNamespacedName") return `${jsxName(node.namespace)}:${jsxName(node.name)}`;
  return node.name;
}

// The JSX methods adapt acorn-jsx, Copyright (C) 2012-2017 by Ingvar Stepanyan (MIT License).
class ItemParser extends Base {
  nesting = 0;
  containers = 0;
  inView = false;
  open: OpenElement[] = [];
  previous?: SettledChildren;

  static item(
    source: string,
    start: number,
    partial: boolean,
    previous?: SettledChildren,
  ): ParsedItem {
    const parser = new ItemParser(
      { ecmaVersion: 2024, sourceType: "module", allowReturnOutsideFunction: true },
      source,
    );
    parser.previous = previous;
    parser.pos = start;
    try {
      parser.nextToken();
      const node = parser.parseItem();
      const needsTerminator =
        node.type === "VariableDeclaration" ||
        (node.type === "ExpressionStatement" && !node.expression.type.startsWith("JSX"));
      if (
        partial &&
        needsTerminator &&
        source[node.end - 1] !== ";" &&
        parser.type === tokTypes.eof
      ) {
        return { kind: "open", node: undefined, pending: start };
      }
      return { kind: "node", node, end: node.end, reach: parser.pos };
    } catch (error) {
      const node = parser.harvest();
      const last = parser.open.at(-1);
      const pending = last ? (last.children.at(-1)?.end ?? last.opening.end) : start;
      if (error instanceof ParseFailure) {
        if (partial && error.truncated)
          return { kind: "open", node, pending, settled: parser.settledChildren() };
        return { kind: "error", error, node, pending };
      }
      const failure =
        error instanceof RangeError
          ? new GenuiError("budget", "The source is nested too deeply. Flatten it.", start)
          : new GenuiError("syntax", String(error instanceof Error ? error.message : error), start);
      return { kind: "error", error: failure, node, pending };
    }
  }

  parseItem(): AstNode {
    if (this.type === jsxTokens.jsxTagStart) {
      const start = this.start;
      this.inView = true;
      this.next();
      return this.parseElement(start, true);
    }
    if (this.type === tokTypes.braceL) return this.parseRootContainer();
    return this.parseStatement(null, true, Object.create(null));
  }

  parseRootContainer(): AstNode {
    const node = this.startNode();
    this.next();
    node.expression =
      this.type === tokTypes.braceR ? this.jsx_parseEmptyExpression() : this.parseExpression();
    if (this.type !== tokTypes.braceR) this.unexpected();
    return this.finishNodeAt(node, "JSXExpressionContainer", this.end);
  }

  harvest(): AstNode | undefined {
    const tail = this.open.at(-1)?.children.at(-1);
    if (tail?.type === "JSXText" && tail.end >= this.input.length) {
      tail.value = tail.value.replace(/&#?\w{0,9}$/, "").trimEnd();
    }
    let inner: AstNode | undefined;
    for (const frame of this.open.toReversed()) {
      const children = inner ? [...frame.children, inner] : frame.children;
      const fragment = !frame.opening.name;
      inner = {
        type: fragment ? "JSXFragment" : "JSXElement",
        start: frame.start,
        end: children.at(-1)?.end ?? frame.opening.end,
        [fragment ? "openingFragment" : "openingElement"]: frame.opening,
        children,
      };
    }
    return inner;
  }

  settledChildren(): SettledChildren | undefined {
    if (!this.open.length) return;
    const settled = new Map<number, readonly AstNode[]>();
    for (const { start, children } of this.open) {
      const tail = children.at(-1);
      if (!tail) continue;
      const growing = tail.type === "JSXText" && tail.end === this.input.length;
      settled.set(start, growing ? children.slice(0, -1) : children);
    }
    return settled;
  }

  parseElement(start: number, root: boolean): AstNode {
    return this.nested(() => {
      const track = this.inView && this.containers === 0;
      const opening = this.startNodeAt(start);
      opening.attributes = [];
      const name = this.jsx_parseElementName();
      if (name) opening.name = name;
      while (this.type !== tokTypes.slash && this.type !== jsxTokens.jsxTagEnd) {
        opening.attributes.push(this.jsx_parseAttribute());
      }
      opening.selfClosing = this.eat(tokTypes.slash);
      if (this.type !== jsxTokens.jsxTagEnd) this.unexpected();
      this.finishNodeAt(opening, name ? "JSXOpeningElement" : "JSXOpeningFragment", this.end);

      const frame: OpenElement = { opening, children: [], start };
      if (track) this.open.push(frame);
      let end = this.end;
      if (opening.selfClosing) {
        if (!root) this.next();
      } else {
        // A closed child leaves the tokenizer in the same JSX text context as the opening tag.
        const previous = track ? this.previous?.get(start) : undefined;
        if (previous?.length) {
          frame.children = previous.slice();
          this.pos = previous.at(-1)?.end ?? this.pos;
        }
        this.next();
        end = this.parseChildren(frame, root);
      }
      if (track) this.open.pop();

      const node = this.startNodeAt(start);
      node[name ? "openingElement" : "openingFragment"] = opening;
      node.children = frame.children;
      return this.finishNodeAt(node, name ? "JSXElement" : "JSXFragment", end);
    });
  }

  parseChildren(frame: OpenElement, root: boolean): number {
    const label = jsxName(frame.opening.name);
    for (;;) {
      if (this.type === jsxTokens.jsxTagStart) {
        const start = this.start;
        this.next();
        if (!this.eat(tokTypes.slash)) {
          frame.children.push(this.parseElement(start, false));
          continue;
        }
        const closing = jsxName(this.jsx_parseElementName() || undefined);
        if (this.type !== jsxTokens.jsxTagEnd) this.unexpected();
        if (closing !== label) {
          this.raise(start, `</${closing}> does not match <${label}>. Close <${label}> first.`);
        }
        const end = this.end;
        if (!root) this.next();
        return end;
      }
      if (this.type === jsxTokens.jsxText) {
        frame.children.push(this.jsx_parseText());
      } else if (this.type === tokTypes.braceL) {
        frame.children.push(this.jsx_parseExpressionContainer());
      } else if (this.type === tokTypes.eof) {
        this.raise(frame.start, `<${label}> is never closed. Add </${label}>.`);
      } else {
        this.unexpected();
      }
    }
  }

  jsx_parseElement(): AstNode {
    const start = this.start;
    this.next();
    return this.parseElement(start, false);
  }

  jsx_parseExpressionContainer(): AstNode {
    this.containers += 1;
    const node = super.jsx_parseExpressionContainer();
    this.containers -= 1;
    return node;
  }

  jsx_readToken(): void {
    let text = "";
    let chunk = this.pos;
    for (;;) {
      const code = this.input.charCodeAt(this.pos);
      const atEnd = this.pos >= this.input.length;
      if (atEnd || code === 60 || code === 123) {
        if (this.pos > this.start) {
          this.finishToken(jsxTokens.jsxText, text + this.input.slice(chunk, this.pos));
        } else if (atEnd) {
          this.finishToken(tokTypes.eof);
        } else if (code === 60 && this.exprAllowed) {
          this.pos += 1;
          this.finishToken(jsxTokens.jsxTagStart);
        } else {
          this.getTokenFromCode(code);
        }
        return;
      }
      if (code === 38) {
        text += this.input.slice(chunk, this.pos) + this.jsx_readEntity();
        chunk = this.pos;
      } else {
        this.pos += 1;
      }
    }
  }

  // Declarations are usually written without semicolons, so a `<Tag` on a new line at bracket
  // depth zero starts the view. A comparison there needs a space after `<`.
  parseExprOp(left: AstNode, ...rest: unknown[]): AstNode {
    return this.startsViewOnNewLine() ? left : super.parseExprOp(left, ...rest);
  }

  parseSubscript(base: AstNode, ...rest: unknown[]): AstNode {
    return this.type === tokTypes.parenL && this.startsViewOnNewLine()
      ? base
      : super.parseSubscript(base, ...rest);
  }

  startsViewOnNewLine(): boolean {
    const depth = this.type === tokTypes.parenL ? 2 : 1;
    if (this.context.length !== depth) return false;
    if (!/[\n\r\u2028\u2029]/.test(this.input.slice(this.lastTokEnd, this.start))) return false;
    return /^(?:\(\s*)?<[>$_\p{ID_Start}]/u.test(this.input.slice(this.start, this.start + 200));
  }

  parseMaybeUnary(...args: unknown[]): AstNode {
    return this.nested(() => super.parseMaybeUnary(...args));
  }

  parseStatement(...args: unknown[]): AstNode {
    return this.nested(() => super.parseStatement(...args));
  }

  nested<T>(parse: () => T): T {
    this.nesting += 1;
    if (this.nesting > LIMITS.syntaxDepth) {
      throw new ParseFailure(
        new GenuiError(
          "budget",
          `Code is nested more than ${LIMITS.syntaxDepth} levels. Flatten it.`,
          this.start,
        ),
        false,
      );
    }
    const result = parse();
    this.nesting -= 1;
    return result;
  }

  raise(offset: number, message: string): never {
    const rest = this.input.slice(this.pos, this.pos + 2);
    const truncated = rest === "" || rest === "." || message === "Unterminated comment";
    throw new ParseFailure(
      new GenuiError("syntax", this.explain(offset, message), offset),
      truncated,
    );
  }

  raiseRecoverable(offset: number, message: string): never {
    this.raise(offset, message);
  }

  explain(offset: number, message: string): string {
    if (message !== "Unexpected token") return /[.?]$/.test(message) ? message : `${message}.`;
    if (offset >= this.input.length) return "The source ends in the middle of a statement or tag.";
    const near = this.input.slice(offset, offset + 24).split(/[\r\n]/)[0];
    return `Unexpected \`${near}\`. Only const and function declarations and JSX are allowed here; put text inside a component.`;
  }
}

export const parseItem = ItemParser.item;

const GAP = /(?:\s|\/\/[^\n\r]*|\/\*[\s\S]*?\*\/|;)*/y;

export function skipGap(source: string, from: number): number {
  GAP.lastIndex = from;
  GAP.exec(source);
  return GAP.lastIndex;
}
